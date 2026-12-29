// The gate every request passes: which host, who, which tenant, may they.

import type { Context, MiddlewareHandler } from 'hono'
import { getCookie } from 'hono/cookie'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { EventStore } from '../storage/types'
import { apiError } from '../errors'
import { config } from '../config'
import { tenantBroadcaster } from '../websocket'
import type { Principal, Tenant } from './control-db'
import { can, requirementFor } from './permissions'
import type { Platform } from './platform'
import { allowedHost, sameOrigin } from './origin'

export const SESSION_COOKIE = 'observe_ai_session'
export const TENANT_HEADER = 'x-observe-tenant'

export interface AppEnv {
  Variables: {
    platform: Platform
    principal: Principal
    tenant: Tenant
    store: EventStore
    dbPath: string
    permission: string
    broadcastToSession: (sessionId: string, msg: object) => void
    broadcastToAll: (msg: object) => void
    broadcastActivity: (sessionId: string, eventId: number, projectId: number | null) => void
  }
}

export function clientIp(c: Context): string {
  if (config.trustProxy) {
    // The last hop is the one our own proxy wrote; earlier ones are claims.
    const last = c.req.header('x-forwarded-for')?.split(',').pop()?.trim()
    if (last) return last.slice(0, 64)
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

export function bearer(header: string | null | undefined): string | null {
  const m = /^Bearer +(\S+)$/i.exec(header ?? '')
  return m ? m[1] : null
}

// By header, not by stream: Node hands over a stream for every POST and DELETE,
// and a DELETE from the dashboard has nothing in it.
function sendsSomethingElseThanJson(c: Context): boolean {
  const type = c.req.header('content-type')
  if (type !== undefined) return !/^application\/json\b/i.test(type)
  return Number(c.req.header('content-length') ?? 0) > 0 || !!c.req.header('transfer-encoding')
}

/** Host allowlist, security headers and JSON-only bodies, for every path. */
export function perimeter(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!allowedHost(c.req.header('host') ?? new URL(c.req.url).host, config)) {
      return apiError(c, 421, 'Unknown host', {
        details: 'Add this hostname to OBSERVE_AI_ALLOWED_HOSTS or set OBSERVE_AI_PUBLIC_URL',
      })
    }
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Frame-Options', 'DENY')
    c.header('Cross-Origin-Opener-Policy', 'same-origin')
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
        "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    )
    if (config.publicUrl.startsWith('https://')) {
      c.header('Strict-Transport-Security', 'max-age=31536000')
    }
    if (c.req.path.startsWith('/api/')) c.header('Cache-Control', 'no-store')
    if (sendsSomethingElseThanJson(c)) {
      return apiError(c, 415, 'Send the body as application/json')
    }
    await next()
  }
}

/** Operators entering a tenant are recorded, at most once an hour each. */
const entered = new Map<string, number>()
function auditEntry(platform: Platform, who: Principal, tenantId: string, ip: string): void {
  const key = `${who.tokenId} ${tenantId}`
  if (Date.now() - (entered.get(key) ?? 0) < 3_600_000) return
  entered.set(key, Date.now())
  platform.control.audit({
    actor: who.name,
    role: who.role,
    tenantId,
    action: 'tenant.enter',
    target: null,
    ip,
  })
}

const AUDITED = new Set(['write', 'delete', 'manage', 'operate'])

/** Authenticate, pick the tenant, check the permission, lend out its store. */
export function gate(platform: Platform): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.set('platform', platform)
    const { control, metrics } = platform

    const raw = bearer(c.req.header('authorization'))
    const cookie = raw ? undefined : getCookie(c, SESSION_COOKIE)
    const principal = raw
      ? control.authenticateToken(raw)
      : control.authenticateWebSession(cookie ?? null)
    if (!principal) {
      if (raw || cookie) metrics.authFailures.inc({ via: raw ? 'token' : 'cookie' })
      c.header('WWW-Authenticate', 'Bearer realm="observe-ai"')
      return apiError(c, 401, 'Sign in, or send an API token', { code: 'UNAUTHENTICATED' })
    }
    c.set('principal', principal)

    // A cookie travels with requests that other pages make; a token does not.
    // SameSite does not help here: every port on localhost is the same site.
    const isWrite = c.req.method !== 'GET' && c.req.method !== 'HEAD'
    if (cookie && isWrite && !sameOrigin(c.req.header('origin'), c.req.header('host'), config)) {
      return apiError(c, 403, 'Cross-origin request refused', { code: 'BAD_ORIGIN' })
    }

    const need = requirementFor(c.req.method, c.req.path)
    if (!need) return apiError(c, 404, 'Not found')
    c.set('permission', need.permission)
    if (!can(principal.role, need.permission)) {
      return apiError(c, 403, `A ${principal.role} token cannot do this`, { code: 'FORBIDDEN' })
    }

    const asked = c.req.header(TENANT_HEADER) ?? null
    if (principal.tenantId !== null && asked !== null && asked !== principal.tenantId) {
      return apiError(c, 403, 'This token belongs to another tenant', { code: 'WRONG_TENANT' })
    }
    const tenantId = principal.tenantId ?? asked
    const ip = clientIp(c)

    // A suspended tenant's own tokens are refused everywhere, not only on its data.
    const tenant = tenantId === null ? null : control.getTenant(tenantId)
    if (
      tenant?.status === 'suspended' &&
      (principal.tenantId !== null || need.permission === 'ingest')
    ) {
      return apiError(c, 403, 'This tenant is suspended', { code: 'SUSPENDED' })
    }

    let release = () => {}
    if (need.tenant) {
      if (tenantId === null) {
        return apiError(c, 400, `Name the tenant in the ${TENANT_HEADER} header`, {
          code: 'TENANT_REQUIRED',
        })
      }
      if (!tenant) return apiError(c, 404, 'No such tenant', { code: 'NO_TENANT' })
      if (principal.tenantId === null) auditEntry(platform, principal, tenant.id, ip)
      const lease = platform.stores.acquire(tenant.id)
      const send = tenantBroadcaster(tenant.id)
      release = lease.release
      c.set('tenant', tenant)
      c.set('store', lease.store)
      c.set('dbPath', lease.dbPath)
      c.set('broadcastToSession', send.toSession)
      c.set('broadcastToAll', send.toAll)
      c.set('broadcastActivity', send.activity)
    }

    try {
      await next()
    } finally {
      release()
    }

    if (isWrite && AUDITED.has(need.permission) && c.res.status < 400) {
      control.audit({
        actor: principal.name,
        role: principal.role,
        tenantId: need.tenant ? tenantId : (c.req.path.split('/tenants/')[1] ?? null),
        action: `${c.req.method} ${c.req.path.replace(/^\/api/, '')}`.slice(0, 300),
        target: null,
        ip,
      })
    }
  }
}
