// The live event stream. Every client belongs to one tenant for as long as it
// is connected, and a broadcast names the tenant it is for.

import { WebSocketServer, WebSocket } from 'ws'
import type { IncomingMessage, Server } from 'http'
import { parseCookie } from './platform/cookie'
import type { WSClientMessage } from './types'
import { config } from './config'
import { checkShutdown, cancelPendingShutdown } from './consumer-tracker'
import type { Platform } from './platform/platform'
import type { Principal } from './platform/control-db'
import { can } from './platform/permissions'
import { MAX_ID_CHARS } from './limits'
import { allowedHost, callerIp, sameOrigin } from './platform/origin'

const RECHECK_MS = 15_000
/** A client this far behind is dropped; it reloads its state on reconnect. */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024

export interface StreamClient {
  ws: WebSocket
  tenantId: string
  principal: Principal
  /** Checks the original credential again: it may have been revoked since. */
  stillValid: () => boolean
  sessionId: string | null
  alive: boolean
}

const clients = new Set<StreamClient>()

type Verdict = { client: Omit<StreamClient, 'ws'> } | { status: number; reason: string }

/** Decide on a handshake. Browsers cannot send headers here, so cookies count. */
export function authorizeStream(platform: Platform, req: IncomingMessage): Verdict {
  const { host, origin } = req.headers
  if (!host || !allowedHost(host, config)) return { status: 421, reason: 'Unknown host' }

  const header = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? '')?.[1]
  const cookie = header ? null : parseCookie(req.headers.cookie, 'observe_ai_session')
  // CORS does not cover WebSockets, so a cookie is honoured only from our own page.
  if (!header && !sameOrigin(origin, host, config)) return { status: 403, reason: 'Bad origin' }

  const check = () =>
    header
      ? platform.control.authenticateToken(header)
      : platform.control.authenticateWebSession(cookie)
  const principal = check()
  if (!principal) return { status: 401, reason: 'Unauthorized' }
  if (!can(principal.role, 'read')) return { status: 403, reason: 'Forbidden' }

  const asked = new URL(req.url ?? '/', 'http://localhost').searchParams.get('tenant')
  if (principal.tenantId !== null && asked !== null && asked !== principal.tenantId) {
    return { status: 403, reason: 'Forbidden' }
  }
  const tenantId = principal.tenantId ?? asked
  if (tenantId === null) return { status: 400, reason: 'Tenant required' }
  const open = () => {
    const tenant = platform.control.getTenant(tenantId)
    return !!tenant && (tenant.status === 'active' || principal.tenantId === null)
  }
  if (!open()) return { status: 403, reason: 'Forbidden' }
  let streams = 0
  for (const client of clients) if (client.tenantId === tenantId) streams++
  if (streams >= config.maxStreamsPerTenant) return { status: 429, reason: 'Too Many Streams' }
  return {
    client: {
      tenantId,
      principal,
      stillValid: () => check() !== null && open(),
      sessionId: null,
      alive: true,
    },
  }
}

export function attachWebSocket(server: Server, platform: Platform): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })

  server.on('upgrade', (req, socket, head) => {
    const refuse = (status: number, reason: string) => {
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
    socket.on('error', () => socket.destroy())
    try {
      if ((req.url ?? '').split('?')[0] !== '/api/events/stream') return refuse(404, 'Not Found')
      const verdict = authorizeStream(platform, req)
      if ('status' in verdict) return refuse(verdict.status, verdict.reason)
      const { principal, tenantId } = verdict.client
      platform.recordEntry(
        principal,
        tenantId,
        callerIp(req.headers['x-forwarded-for'], req.socket.remoteAddress, config),
      )
      wss.handleUpgrade(req, socket, head, (ws) => accept({ ws, ...verdict.client }))
    } catch (err) {
      console.error('[WS] handshake failed:', err)
      refuse(500, 'Internal Server Error')
    }
  })

  function accept(client: StreamClient) {
    const { ws } = client
    clients.add(client)
    platform.metrics.clients.inc({ tenant: client.tenantId })
    cancelPendingShutdown()

    ws.on('message', (raw) => {
      let msg: WSClientMessage
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return // not ours; the stream carries nothing a client must get right
      }
      if (msg?.type === 'subscribe' && typeof msg.sessionId === 'string') {
        if (msg.sessionId.length <= MAX_ID_CHARS) client.sessionId = msg.sessionId
      } else if (msg?.type === 'unsubscribe') {
        client.sessionId = null
      }
    })
    ws.on('pong', () => {
      client.alive = true
    })
    ws.on('error', () => ws.terminate())
    ws.on('close', () => {
      if (!clients.delete(client)) return
      platform.metrics.clients.dec({ tenant: client.tenantId })
      checkShutdown()
    })
  }

  // The admin CLI can revoke a token from another process, so the database is
  // asked again rather than waiting for this process to be told.
  const timer = setInterval(() => {
    dropClients((client) => !client.stillValid())
    for (const client of clients) {
      if (!client.alive) {
        client.ws.terminate()
        continue
      }
      client.alive = false
      client.ws.ping()
    }
  }, RECHECK_MS)

  return () => {
    clearInterval(timer)
    for (const client of clients) client.ws.close(1001, 'Server is stopping')
    wss.close()
  }
}

/** Disconnect clients whose access has ended. */
export function dropClients(match: (client: StreamClient) => boolean): void {
  for (const client of clients) {
    if (match(client)) client.ws.close(4401, 'Access ended')
  }
}

function send(match: (client: StreamClient) => boolean, message: object): void {
  // Encoded once: every client's queue then points at the same bytes.
  let data: Buffer | undefined
  for (const client of clients) {
    if (!match(client) || client.ws.readyState !== WebSocket.OPEN) continue
    if (client.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      client.ws.terminate()
      continue
    }
    client.ws.send((data ??= Buffer.from(JSON.stringify(message))), { binary: false })
  }
}

// Activity pings tell a tenant's clients that a session just received an event,
// so the sidebar can animate a pulse. Throttled to one per session per window,
// so a busy session does not flood every connected client.
export const ACTIVITY_PING_THROTTLE_MS = 5_000
const MAX_THROTTLE_ENTRIES = 10_000
const lastActivity = new Map<string, number>()

/** Pure throttle predicate — testable without any WS machinery.
 *  Returns true if a ping should be sent now; caller must update the map. */
export function shouldBroadcastActivity(
  lastMap: Map<string, number>,
  sessionId: string,
  now: number,
  thresholdMs: number = ACTIVITY_PING_THROTTLE_MS,
): boolean {
  const last = lastMap.get(sessionId)
  if (last === undefined) return true
  return now - last >= thresholdMs
}

/** The three ways a route may broadcast, bound to one tenant. */
export function tenantBroadcaster(tenantId: string) {
  const toAll = (message: object) => send((c) => c.tenantId === tenantId, message)
  return {
    toAll,
    toSession: (sessionId: string, message: object) =>
      send((c) => c.tenantId === tenantId && c.sessionId === sessionId, message),
    activity: (sessionId: string, eventId: number, projectId: number | null) => {
      const now = Date.now()
      const key = `${tenantId} ${sessionId}`
      if (!shouldBroadcastActivity(lastActivity, key, now)) return
      if (lastActivity.size >= MAX_THROTTLE_ENTRIES) lastActivity.clear()
      lastActivity.set(key, now)
      toAll({ type: 'activity', data: { sessionId, projectId, eventId, ts: now } })
    },
  }
}

export function getClientCount(): number {
  return clients.size
}
