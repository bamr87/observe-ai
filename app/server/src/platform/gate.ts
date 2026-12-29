// The gate every request passes: which host, who, which tenant, may they.

import type { Context, MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { getCookie } from 'hono/cookie'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { EventStore } from '../storage/types'
import { apiError } from '../errors'
import { config } from '../config'
import { tenantBroadcaster } from '../websocket'
import type { Principal, Tenant } from './control-db'
import { can, requirementFor, type Permission } from './permissions'
import type { Platform, Refusal } from './platform'
import { allowedHost, callerIp, sameOrigin } from './origin'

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
    /** Signed in with a browser session, not with a token. */
    viaCookie: boolean
    broadcastToSession: (sessionId: string, msg: object) => void
    broadcastToAll: (msg: object) => void
    broadcastActivity: (sessionId: string, eventId: number, projectId: number | null) => void
  }
}

export function clientIp(c: Context): string {
  let address: string | undefined
  try {
    address = getConnInfo(c).remote.address
  } catch {
    // no socket: a request made by a test
  }
  return callerIp(c.req.header('x-forwarded-for'), address, config)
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

const AUDITED = new Set(['write', 'delete', 'manage', 'operate'])
/** Only an event carries a prompt or a tool's output. Everything else is a form. */
const FORM_BYTES = 1024 * 1024

interface Admitted {
  principal: Principal
  viaCookie: boolean
  permission: Permission
  /** Null when the route is about the platform and not one tenant's data. */
  tenant: Tenant | null
}

/** Who is calling, for which tenant, and whether they may. A Response is a refusal. */
function admit(c: Context<AppEnv>, platform: Platform): Admitted | Response {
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

  // A cookie travels with requests that other pages make; a token does not.
  // SameSite does not help here: every port on localhost is the same site.
  if (cookie && isWrite(c) && !sameOrigin(c.req.header('origin'), c.req.header('host'), config)) {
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

  // A suspended tenant's own tokens are refused everywhere, not only on its data.
  const tenant = tenantId === null ? null : control.getTenant(tenantId)
  if (
    tenant?.status === 'suspended' &&
    (principal.tenantId !== null || need.permission === 'ingest')
  ) {
    return apiError(c, 403, 'This tenant is suspended', { code: 'SUSPENDED' })
  }
  if (need.tenant && tenantId === null) {
    return apiError(c, 400, `Name the tenant in the ${TENANT_HEADER} header`, {
      code: 'TENANT_REQUIRED',
    })
  }
  if (need.tenant && !tenant) return apiError(c, 404, 'No such tenant', { code: 'NO_TENANT' })
  return {
    principal,
    viaCookie: !!cookie,
    permission: need.permission,
    tenant: need.tenant ? tenant : null,
  }
}

const isWrite = (c: Context) => c.req.method !== 'GET' && c.req.method !== 'HEAD'

/** Read the whole body into memory, within limits. A Response is a refusal. */
async function readBody(
  c: Context<AppEnv>,
  platform: Platform,
  { principal, permission }: Admitted,
): Promise<number | Response> {
  const maxSize =
    permission === 'ingest' ? config.maxBodyBytes : Math.min(config.maxBodyBytes, FORM_BYTES)
  const chunked = !!c.req.header('transfer-encoding')
  const expect = chunked ? maxSize : Number(c.req.header('content-length') ?? 0)
  const tooBig = () => apiError(c, 413, `The body is over ${maxSize} bytes`)
  if (expect > maxSize) return tooBig()

  const giveBack = platform.reserveBody(principal.tenantId ?? 'platform', expect)
  if (!giveBack) {
    c.header('Retry-After', '1')
    return apiError(c, 429, 'Too many large requests at the same time')
  }
  try {
    let bytes = 0
    const refused = await bodyLimit({ maxSize, onError: tooBig })(c, async () => {
      // Kept by the request, so a route's own c.req.json() does not wait again.
      bytes = (await c.req.arrayBuffer()).byteLength
    })
    return refused ?? bytes
  } catch {
    return apiError(c, 400, 'The body did not arrive')
  } finally {
    giveBack()
  }
}

/** Authenticate, pick the tenant, check the permission, lend out its store. */
export function gate(platform: Platform): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.set('platform', platform)
    const { control, metrics } = platform

    // Nothing is read from a caller who has not been let in.
    let pass = admit(c, platform)
    if (pass instanceof Response) return pass
    const refuse = ({ status, reason, message }: Refusal, tenant: Tenant) => {
      metrics.rejected.inc({ tenant: tenant.id, reason })
      if (status === 429) c.header('Retry-After', '60')
      return apiError(c, status, message)
    }
    if (isWrite(c)) {
      const over = pass.permission === 'ingest' && pass.tenant && platform.rateRefusal(pass.tenant)
      if (over) return refuse(over, pass.tenant!)
      const bytes = await readBody(c, platform, pass)
      if (bytes instanceof Response) return bytes
      // A body can take a minute to arrive. The token may have been revoked since,
      // or the tenant suspended, or deleted and made again.
      pass = admit(c, platform)
      if (pass instanceof Response) return pass

      const { tenant, permission } = pass
      const refusal =
        tenant &&
        (permission === 'ingest'
          ? platform.ingestRefusal(tenant, bytes)
          : platform.changeRefusal(tenant, c.req.method))
      if (refusal) return refuse(refusal, tenant)
    }

    // No waiting from here to the route: what was just checked still holds.
    const { principal, permission, tenant, viaCookie } = pass
    const ip = clientIp(c)
    c.set('principal', principal)
    c.set('viaCookie', viaCookie)
    let release = () => {}
    if (tenant) {
      platform.recordEntry(principal, tenant.id, ip)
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

    if (isWrite(c) && AUDITED.has(permission) && c.res.status < 400) {
      control.audit({
        actor: principal.name,
        role: principal.role,
        tenantId: tenant ? tenant.id : (c.req.path.split('/tenants/')[1] ?? null),
        action: `${c.req.method} ${c.req.path.replace(/^\/api/, '')}`.slice(0, 300),
        target: null,
        ip,
      })
    }
  }
}
