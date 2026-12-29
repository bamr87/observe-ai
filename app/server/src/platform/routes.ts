// Sign-in, tenant administration and platform administration.

import { Hono } from 'hono'
import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { apiError } from '../errors'
import { config } from '../config'
import { dropClients } from '../websocket'
import { ControlError, type Principal, type Tenant } from './control-db'
import { can, isRole, TENANT_ROLES, type Permission } from './permissions'
import { SettingsError, parseSettingsPatch } from './settings'
import { SESSION_COOKIE, clientIp, type AppEnv } from './gate'
import type { Platform } from './platform'
import { sameOrigin } from './origin'

const WEB_SESSION_MS = 12 * 3_600_000
const ALL: Permission[] = ['read', 'write', 'delete', 'manage', 'operate', 'ingest']

const secureCookie = (c: Context) =>
  config.publicUrl.startsWith('https://') ||
  (config.trustProxy && c.req.header('x-forwarded-proto') === 'https')

function describe(platform: Platform, who: Principal) {
  const brief = (t: Tenant) => ({ id: t.id, name: t.name, status: t.status })
  const own = who.tenantId ? platform.control.getTenant(who.tenantId) : null
  return {
    name: who.name,
    role: who.role,
    permissions: ALL.filter((p) => can(who.role, p)),
    tenant: own ? brief(own) : null,
    tenants: can(who.role, 'operate')
      ? platform.control.listTenants().map(brief)
      : own
        ? [brief(own)]
        : [],
  }
}

/** Sign-in is the one /api route that takes a credential in its body. */
export function loginRouter(platform: Platform) {
  const router = new Hono<AppEnv>()
  router.post('/api/auth/login', async (c) => {
    // Without this another page could sign the browser in as somebody else.
    const origin = c.req.header('origin')
    if (origin && !sameOrigin(origin, c.req.header('host'), config)) {
      return apiError(c, 403, 'Cross-origin request refused', { code: 'BAD_ORIGIN' })
    }
    const body = (await c.req.json().catch(() => null)) as {
      token?: unknown
      code?: unknown
    } | null
    const { control, metrics } = platform
    const token = typeof body?.token === 'string' ? body.token : null
    const code = typeof body?.code === 'string' ? body.code : null
    const tokenId = code
      ? platform.redeemLoginCode(code)
      : control.authenticateToken(token)?.tokenId
    const id = tokenId ? control.createWebSession(tokenId, WEB_SESSION_MS) : null
    // Read it back, so a token revoked since the code was issued is refused.
    const who = control.authenticateWebSession(id)
    if (!id || !who) {
      metrics.authFailures.inc({ via: 'login' })
      return apiError(
        c,
        401,
        code ? 'That sign-in link has expired or was used' : 'That token is not valid',
        {
          code: 'BAD_CREDENTIAL',
        },
      )
    }
    if (!can(who.role, 'read')) {
      control.deleteWebSession(id)
      return apiError(c, 403, `A ${who.role} token cannot open the dashboard`, {
        code: 'FORBIDDEN',
      })
    }
    setCookie(c, SESSION_COOKIE, id, {
      httpOnly: true,
      sameSite: 'Strict',
      secure: secureCookie(c),
      path: '/',
      maxAge: WEB_SESSION_MS / 1000,
    })
    control.audit({
      actor: who.name,
      role: who.role,
      tenantId: who.tenantId,
      action: 'login',
      target: null,
      ip: clientIp(c),
    })
    return c.json(describe(platform, who))
  })
  return router
}

const fail = (c: Context, err: unknown) => {
  if (err instanceof ControlError || err instanceof SettingsError) {
    return apiError(c, 400, err.message)
  }
  throw err
}

type Body = Record<string, unknown>
const bodyOf = async (c: Context): Promise<Body> => {
  const body = await c.req.json().catch(() => null)
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Body) : {}
}
const optionalText = (v: unknown) => (typeof v === 'string' ? v : undefined)
const page = (c: Context) => ({
  limit: Number(c.req.query('limit')) || 100,
  before: Number(c.req.query('before')) || undefined,
})

export function adminRouter(platform: Platform) {
  const router = new Hono<AppEnv>()
  const { control, stores } = platform

  // --- the caller ------------------------------------------------------------
  router.get('/auth/me', (c) => c.json(describe(platform, c.get('principal'))))
  router.post('/auth/logout', (c) => {
    const id = getCookie(c, SESSION_COOKIE)
    if (id) control.deleteWebSession(id)
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure: secureCookie(c) })
    return c.json({ ok: true })
  })
  router.post('/auth/code', (c) =>
    c.json({ code: platform.issueLoginCode(c.get('principal').tokenId) }),
  )

  // --- one tenant, by its own admin or an operator ----------------------------
  router.get('/tenant', (c) => {
    const { id, name, status, settings, createdAt } = c.get('tenant')
    return c.json({ id, name, status, settings, createdAt, sizeBytes: stores.sizeBytes(id) })
  })
  router.patch('/tenant/settings', async (c) => {
    try {
      const isOperator = can(c.get('principal').role, 'operate')
      const settings = parseSettingsPatch(await bodyOf(c), isOperator)
      return c.json(control.updateTenant(c.get('tenant').id, { settings }).settings)
    } catch (err) {
      return fail(c, err)
    }
  })
  router.get('/tenant/tokens', (c) => c.json(control.listTokens(c.get('tenant').id)))
  router.post('/tenant/tokens', async (c) => {
    const body = await bodyOf(c)
    if (!isRole(body.role) || !TENANT_ROLES.includes(body.role)) {
      return apiError(c, 400, `role must be one of ${TENANT_ROLES.join(', ')}`)
    }
    const days = body.expiresInDays ?? null
    if (days !== null && !(typeof days === 'number' && days > 0 && days <= 3650)) {
      return apiError(c, 400, 'expiresInDays must be a number from 1 to 3650')
    }
    try {
      const { token, info } = control.createToken({
        tenantId: c.get('tenant').id,
        role: body.role,
        name: optionalText(body.name) ?? '',
        expiresAt: days === null ? null : Date.now() + (days as number) * 86_400_000,
      })
      return c.json({ ...info, token }, 201)
    } catch (err) {
      return fail(c, err)
    }
  })
  router.delete('/tenant/tokens/:id', (c) => {
    const id = c.req.param('id')
    if (!control.revokeToken(id, c.get('tenant').id))
      return apiError(c, 404, 'No such active token')
    dropClients((client) => client.principal.tokenId === id)
    return c.json({ ok: true })
  })
  router.get('/tenant/audit', (c) => {
    const { limit, before } = page(c)
    return c.json(control.listAudit(c.get('tenant').id, limit, before))
  })

  // --- all tenants, operators only --------------------------------------------
  const full = (t: Tenant) => ({ ...t, sizeBytes: stores.sizeBytes(t.id) })
  router.get('/platform/tenants', (c) => c.json(control.listTenants().map(full)))
  router.post('/platform/tenants', async (c) => {
    const body = await bodyOf(c)
    try {
      const settings = parseSettingsPatch(body.settings ?? {}, true)
      const tenant = control.createTenant({
        id: optionalText(body.id) ?? '',
        name: optionalText(body.name),
        settings,
      })
      return c.json(full(tenant), 201)
    } catch (err) {
      return fail(c, err)
    }
  })
  router.get('/platform/tenants/:id', (c) => {
    const tenant = control.getTenant(c.req.param('id'))
    return tenant ? c.json(full(tenant)) : apiError(c, 404, 'No such tenant')
  })
  router.patch('/platform/tenants/:id', async (c) => {
    const id = c.req.param('id')
    if (!control.getTenant(id)) return apiError(c, 404, 'No such tenant')
    const body = await bodyOf(c)
    if (body.status !== undefined && body.status !== 'active' && body.status !== 'suspended') {
      return apiError(c, 400, 'status must be active or suspended')
    }
    try {
      const tenant = control.updateTenant(id, {
        name: optionalText(body.name),
        status: body.status,
        settings: body.settings === undefined ? undefined : parseSettingsPatch(body.settings, true),
      })
      if (tenant.status === 'suspended') {
        dropClients((client) => client.principal.tenantId === id)
      }
      return c.json(full(tenant))
    } catch (err) {
      return fail(c, err)
    }
  })
  router.delete('/platform/tenants/:id', async (c) => {
    const id = c.req.param('id')
    if (!control.getTenant(id)) return apiError(c, 404, 'No such tenant')
    if (c.req.query('confirm') !== id) {
      return apiError(c, 400, 'Repeat the tenant id in ?confirm= to delete it')
    }
    dropClients((client) => client.tenantId === id)
    // Access goes first: from here on nobody can open the store again.
    control.deleteTenant(id)
    return c.json({ ok: true, movedTo: stores.retire(id) })
  })
  router.get('/platform/audit', (c) => {
    const { limit, before } = page(c)
    return c.json(control.listAudit(undefined, limit, before))
  })

  return router
}
