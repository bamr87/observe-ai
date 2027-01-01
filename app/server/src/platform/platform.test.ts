// Tenant isolation and access control, through the app that index.ts serves.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getRequestListener } from '@hono/node-server'
import { WebSocket } from 'ws'
import { createApp } from '../app'
import { attachWebSocket } from '../websocket'
import { Platform } from './platform'
import { requirementFor, type Role } from './permissions'
import { generateToken } from './tokens'
import { sweepTenant } from './retention'

let dir: string
let platform: Platform
let app: ReturnType<typeof createApp>
const t: Record<string, string> = {}

const token = (tenantId: string | null, role: Role, extra = {}) =>
  platform.control.createToken({ tenantId, role, name: `${tenantId}-${role}`, ...extra }).token

type Init = { method?: string; body?: unknown; headers?: Record<string, string> }
const call = (as: string | null, path: string, { method, body, headers }: Init = {}) =>
  app.request(path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: {
      ...(as ? { Authorization: `Bearer ${as}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json()

const event = (over: Record<string, unknown> = {}) => ({
  agentClass: 'claude-code',
  sessionId: 'same-session',
  agentId: 'same-session',
  hookName: 'UserPromptSubmit',
  timestamp: Date.now(),
  cwd: '/work/app',
  payload: { prompt: 'hello' },
  _meta: { project: { slug: 'same-project' } },
  ...over,
})

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  dir = mkdtempSync(join(tmpdir(), 'observe-ai-'))
  platform = new Platform({ dataDir: dir })
  for (const id of ['acme', 'globex']) {
    platform.control.createTenant({ id })
    for (const role of ['admin', 'member', 'viewer', 'ingest'] as Role[]) {
      t[`${id}.${role}`] = token(id, role)
    }
  }
  t.operator = token(null, 'operator')
  t.monitor = token(null, 'monitor')
  app = createApp(platform)
})
afterEach(() => {
  platform.close()
  rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

/** Both tenants hold the same ids, so a missing scope shows the wrong text. */
async function seedBoth() {
  for (const id of ['acme', 'globex']) {
    const res = await call(t[`${id}.ingest`], '/api/events', {
      body: event({ payload: { prompt: `private to ${id}` } }),
    })
    expect(res.status).toBe(201)
  }
}

describe('no route is open by accident', () => {
  const PUBLIC = new Set([
    '/healthz',
    '/readyz',
    '/api/health',
    '/api/auth/login',
    '/api/auth/desktop', // same-origin challenge, requires approval on the desktop
    '/api/auth/proof',
  ])
  const routes = () =>
    app.routes
      .filter((r) => r.method !== 'ALL')
      .map((r) => ({ method: r.method, path: r.path.replace(/:[A-Za-z]+/g, '1') }))
      .filter((r) => !PUBLIC.has(r.path))

  test('every registered route has a permission rule', () => {
    expect(routes().length).toBeGreaterThan(40)
    expect(routes().filter((r) => !requirementFor(r.method, r.path))).toEqual([])
  })

  test('every one of them answers 401 without a credential', async () => {
    for (const { method, path } of routes()) {
      const res = await call(null, path, { method, ...(method === 'GET' ? {} : { body: {} }) })
      expect([method, path, res.status]).toEqual([method, path, 401])
    }
  })

  test('an unknown API path is 401 without a credential and 404 with one', async () => {
    expect((await call(null, '/api/nope')).status).toBe(401)
    expect((await call(t.operator, '/api/nope')).status).toBe(404)
  })
})

describe('tenant isolation', () => {
  test('identical ids in two tenants never mix', async () => {
    await seedBoth()
    for (const [mine, theirs] of [
      ['acme', 'globex'],
      ['globex', 'acme'],
    ]) {
      const admin = t[`${mine}.admin`]
      const seen = [
        await json(call(admin, '/api/projects')),
        await json(call(admin, '/api/projects/1/sessions')),
        await json(call(admin, '/api/sessions/recent')),
        await json(call(admin, '/api/sessions/same-session')),
        await json(call(admin, '/api/sessions/same-session/agents')),
        await json(call(admin, '/api/sessions/same-session/events')),
      ]
      const text = JSON.stringify(seen)
      expect(text).toContain(`private to ${mine}`)
      expect(text).not.toContain(theirs)
      expect(seen[5]).toHaveLength(1)
    }
  })

  test("one tenant's deletes and edits leave the other as it was", async () => {
    await seedBoth()
    const before = await json(call(t['globex.admin'], '/api/sessions/same-session/events'))
    await call(t['acme.admin'], '/api/sessions/same-session', {
      method: 'PATCH',
      body: { slug: 'renamed' },
    })
    for (const path of ['/api/sessions/same-session', '/api/projects/1', '/api/data']) {
      expect((await call(t['acme.admin'], path, { method: 'DELETE' })).status).toBe(200)
    }
    expect(await json(call(t['acme.admin'], '/api/projects'))).toEqual([])
    expect(await json(call(t['globex.admin'], '/api/sessions/same-session/events'))).toEqual(before)
    expect((await json(call(t['globex.admin'], '/api/sessions/same-session'))).slug).not.toBe(
      'renamed',
    )
  })

  test('naming another tenant is refused, not quietly ignored', async () => {
    const res = await call(t['acme.admin'], '/api/projects', {
      headers: { 'X-Observe-Tenant': 'globex' },
    })
    expect(res.status).toBe(403)
  })

  test("a tenant's admin cannot see or revoke another tenant's tokens", async () => {
    const theirs = (await json(call(t['globex.admin'], '/api/tenant/tokens')))[0]
    const mine = await json(call(t['acme.admin'], '/api/tenant/tokens'))
    expect(mine.every((x: any) => x.tenantId === 'acme')).toBe(true)
    const res = await call(t['acme.admin'], `/api/tenant/tokens/${theirs.id}`, { method: 'DELETE' })
    expect(res.status).toBe(404)
    expect((await call(t[`globex.${theirs.role}`], '/api/auth/me')).status).toBe(200)
  })

  test('the audit log a tenant reads holds only its own entries', async () => {
    await call(t['globex.admin'], '/api/tenant/settings', {
      method: 'PATCH',
      body: { retentionDays: 5 },
    })
    expect(await json(call(t['acme.admin'], '/api/tenant/audit'))).toEqual([])
    expect(await json(call(t['globex.admin'], '/api/tenant/audit'))).toHaveLength(1)
    expect(await json(call(t.operator, '/api/platform/audit'))).toHaveLength(1)
  })

  test('operators name a tenant explicitly, and entering one is recorded', async () => {
    await seedBoth()
    expect((await call(t.operator, '/api/projects')).status).toBe(400)
    const headers = { 'X-Observe-Tenant': 'acme' }
    const events = await call(t.operator, '/api/sessions/same-session/events', { headers })
    expect(await events.text()).toContain('private to acme')
    const audit = await json(call(t['acme.admin'], '/api/tenant/audit'))
    expect(audit.map((a: any) => a.action)).toContain('tenant.enter')
  })

  test('a tenant id cannot reach outside its directory', () => {
    for (const id of ['../acme', 'a/b', '..', '.', '', 'A', '-a', 'a-', 'a'.repeat(64), 'a\0']) {
      expect(() => platform.control.createTenant({ id })).toThrow()
      expect(() => platform.stores.acquire(id)).toThrow()
    }
  })
})

test('a tenant deleted and made again by another process starts empty', async () => {
  await seedBoth()
  const cli = new Platform({ dataDir: dir })
  cli.deleteTenant('acme')
  cli.createTenant({ id: 'acme' })
  cli.close()
  const admin = token('acme', 'admin')
  expect(await json(call(admin, '/api/projects'))).toEqual([])
  await call(token('acme', 'ingest'), '/api/events', {
    body: event({ payload: { prompt: 'new' } }),
  })
  const text = await (await call(admin, '/api/sessions/same-session/events')).text()
  expect(text).toContain('new')
  expect(text).not.toContain('private to acme')
})

describe('roles', () => {
  const attempts: Array<[string, string, Init, Role[]]> = [
    ['read', '/api/projects', {}, ['admin', 'member', 'viewer']],
    ['write', '/api/projects', { body: { name: 'x' } }, ['admin', 'member']],
    ['delete', '/api/data', { method: 'DELETE' }, ['admin']],
    ['manage', '/api/tenant/tokens', {}, ['admin']],
    ['operate', '/api/platform/tenants', {}, []],
    ['metrics', '/metrics', {}, []],
    ['ingest', '/api/events', { body: event() }, ['admin', 'ingest']],
  ]
  test.each(attempts)('%s', async (_name, path, init, allowed) => {
    for (const role of ['admin', 'member', 'viewer', 'ingest'] as Role[]) {
      const { status } = await call(t[`acme.${role}`], path, init)
      expect([role, status === 403]).toEqual([role, !allowed.includes(role)])
    }
  })

  test('the monitor token reads metrics and nothing else', async () => {
    await seedBoth()
    const res = await call(t.monitor, '/metrics')
    const text = await res.text()
    expect(text).toContain('observe_ai_events_ingested_total{tenant="acme"} 1')
    expect(text).not.toContain('private to')
    expect((await call(t.monitor, '/api/platform/tenants')).status).toBe(403)
    const headers = { 'X-Observe-Tenant': 'acme' }
    expect((await call(t.monitor, '/api/projects', { headers })).status).toBe(403)
  })

  test("an admin cannot mint a platform token or raise the operator's limits", async () => {
    for (const role of ['operator', 'monitor', 'root', undefined]) {
      const res = await call(t['acme.admin'], '/api/tenant/tokens', { body: { name: 'x', role } })
      expect(res.status).toBe(400)
    }
    const patch = (body: unknown) =>
      call(t['acme.admin'], '/api/tenant/settings', { method: 'PATCH', body })
    for (const body of [{ maxDbBytes: 0 }, { transcripts: true }, { maxEventsPerMinute: 0 }]) {
      expect((await patch(body)).status).toBe(400)
    }
    expect((await patch({ retentionDays: 30, content: 'metadata' })).status).toBe(200)
    expect((await patch({ retentionDays: -1 })).status).toBe(400)
    expect((await patch({ nonsense: 1 })).status).toBe(400)
  })
})

describe('tokens', () => {
  test('only a hash is stored, and the value is shown once', async () => {
    const made = await json(
      call(t['acme.admin'], '/api/tenant/tokens', { body: { name: 'laptop', role: 'ingest' } }),
    )
    expect(made.token).toMatch(/^oai_[a-z0-9]{12}_[A-Za-z0-9_-]{43}$/)
    const listed = await (await call(t['acme.admin'], '/api/tenant/tokens')).text()
    const secret = made.token.split('_').slice(2).join('_')
    expect(listed).not.toContain(secret)
    platform.control['db'].pragma('wal_checkpoint(TRUNCATE)')
    expect(readFileSync(join(dir, 'control.db')).includes(secret)).toBe(false)
  })

  test('revoked, expired, altered and unknown tokens are refused', async () => {
    const list = await json(call(t['acme.admin'], '/api/tenant/tokens'))
    const viewer = list.find((x: any) => x.role === 'viewer')
    await call(t['acme.admin'], `/api/tenant/tokens/${viewer.id}`, { method: 'DELETE' })
    const good = t['acme.member']
    const altered = good.slice(0, -1) + (good.endsWith('A') ? 'B' : 'A')
    const expired = token('acme', 'viewer', { expiresAt: Date.now() - 1 })
    for (const bad of [t['acme.viewer'], expired, altered, generateToken().token, 'x', '']) {
      expect((await call(bad || null, '/api/projects')).status).toBe(401)
    }
    expect((await call(good, '/api/projects')).status).toBe(200)
  })

  test('suspending a tenant stops its tokens and lets operators look', async () => {
    await seedBoth()
    const patch = (status: string) =>
      call(t.operator, '/api/platform/tenants/acme', { method: 'PATCH', body: { status } })
    await patch('suspended')
    expect((await call(t['acme.admin'], '/api/projects')).status).toBe(403)
    expect((await call(t['acme.ingest'], '/api/events', { body: event() })).status).toBe(403)
    expect((await call(t['globex.admin'], '/api/projects')).status).toBe(200)
    const headers = { 'X-Observe-Tenant': 'acme' }
    expect((await call(t.operator, '/api/projects', { headers })).status).toBe(200)
    await patch('active')
    expect((await call(t['acme.admin'], '/api/projects')).status).toBe(200)
  })

  test('deleting a tenant needs its id twice, ends access and keeps the files aside', async () => {
    await seedBoth()
    const del = (q: string) =>
      call(t.operator, `/api/platform/tenants/acme${q}`, { method: 'DELETE' })
    expect((await del('')).status).toBe(400)
    const { movedTo } = await json(del('?confirm=acme'))
    expect(existsSync(join(movedTo, 'observe.db'))).toBe(true)
    expect((await call(t['acme.admin'], '/api/projects')).status).toBe(401)
    platform.control.createTenant({ id: 'acme' })
    expect(await json(call(token('acme', 'admin'), '/api/projects'))).toEqual([])
  })
})

describe('browser sessions', () => {
  const origin = { Origin: 'http://localhost', Host: 'localhost' }
  const login = (body: unknown, headers: Record<string, string> = origin) =>
    call(null, '/api/auth/login', { body, headers })
  const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]

  test('a token buys an HttpOnly, SameSite=Strict cookie', async () => {
    const res = await login({ token: t['acme.member'] })
    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie')).toMatch(/HttpOnly.*SameSite=Strict/i)
    const me = await json(call(null, '/api/auth/me', { headers: { Cookie: cookieOf(res) } }))
    expect(me).toMatchObject({ role: 'member', tenant: { id: 'acme' }, tenants: [{ id: 'acme' }] })
  })

  test('another origin, even another localhost port, cannot use the cookie to write', async () => {
    const Cookie = cookieOf(await login({ token: t['acme.admin'] }))
    const wipe = (headers: Record<string, string>) =>
      call(null, '/api/data', {
        method: 'DELETE',
        headers: { Cookie, Host: 'localhost', ...headers },
      })
    expect((await wipe({ Origin: 'https://evil.example' })).status).toBe(403)
    expect((await wipe({ Origin: 'http://localhost:3000' })).status).toBe(403)
    expect((await wipe({ Origin: 'null' })).status).toBe(403)
    expect((await wipe({})).status).toBe(403)
    expect((await wipe({ Origin: 'http://localhost' })).status).toBe(200)
  })

  test('another page cannot sign the browser in', async () => {
    const evil = { Origin: 'http://localhost:3000', Host: 'localhost' }
    expect((await login({ token: t['acme.admin'] }, evil)).status).toBe(403)
  })

  test('revoking the token ends its browser session', async () => {
    const Cookie = cookieOf(await login({ token: t['acme.member'] }))
    const id = t['acme.member'].split('_')[1]
    await call(t['acme.admin'], `/api/tenant/tokens/${id}`, { method: 'DELETE' })
    expect((await call(null, '/api/auth/me', { headers: { Cookie } })).status).toBe(401)
  })

  test('sign-out ends the session on the server', async () => {
    const Cookie = cookieOf(await login({ token: t['acme.member'] }))
    await call(null, '/api/auth/logout', { method: 'POST', headers: { Cookie, ...origin } })
    expect((await call(null, '/api/auth/me', { headers: { Cookie } })).status).toBe(401)
  })

  test('a sign-in code works once, and only while its token does', async () => {
    const code = async (as: string) =>
      (await json(call(as, '/api/auth/code', { method: 'POST' }))).code
    const first = await code(t['acme.member'])
    expect((await login({ code: first })).status).toBe(200)
    expect((await login({ code: first })).status).toBe(401)
    const second = await code(t['acme.member'])
    platform.control.revokeToken(t['acme.member'].split('_')[1], 'acme')
    expect((await login({ code: second })).status).toBe(401)
  })

  test('send-only and scrape-only tokens cannot sign in', async () => {
    for (const as of [t['acme.ingest'], t.monitor]) {
      const res = await login({ token: as })
      expect(res.status).toBe(403)
      expect(res.headers.get('set-cookie')).toBeNull()
    }
  })
})

describe('ingest limits and retention', () => {
  const settings = (s: object) => platform.control.updateTenant('acme', { settings: s })

  test('one tenant over its rate does not slow another', async () => {
    settings({ maxEventsPerMinute: 2 })
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    const post = async (id: string, n: number) =>
      (await call(t[`${id}.ingest`], '/api/events', { body: event({ payload: { n } }) })).status
    expect([await post('acme', 1), await post('acme', 2), await post('acme', 3)]).toEqual([
      201, 201, 429,
    ])
    expect(await post('globex', 1)).toBe(201)
  })

  test('a full tenant stops accepting and can still read', async () => {
    await seedBoth()
    settings({ maxDbBytes: 1 })
    const res = await call(t['acme.ingest'], '/api/events', { body: event({ hookName: 'Stop' }) })
    expect(res.status).toBe(507)
    expect((await call(t['acme.viewer'], '/api/projects')).status).toBe(200)
  })

  test('retention goes by arrival time, not by what the sender claims', async () => {
    await call(t['acme.ingest'], '/api/events', {
      body: event({ sessionId: 's1', timestamp: 1000 }),
    })
    expect(await sweepTenant(platform, 'acme', 1)).toEqual({ events: 0, sessions: 0 })
    const lease = platform.stores.acquire('acme')
    lease.store['db'].exec('UPDATE events SET created_at = 1000')
    lease.release()
    expect(await sweepTenant(platform, 'acme', 1)).toEqual({ events: 1, sessions: 1 })
  })

  test('secrets are masked on disk, in the answer and on the stream', async () => {
    const secret = `ghp_${'a1'.repeat(18)}`
    await call(t['acme.ingest'], '/api/events', { body: event({ payload: { prompt: secret } }) })
    const stored = await (await call(t['acme.admin'], '/api/sessions/same-session/events')).text()
    expect(stored).toContain('[redacted:github-token]')
    const lease = platform.stores.acquire('acme')
    lease.store['db'].pragma('wal_checkpoint(TRUNCATE)')
    lease.release()
    expect(readFileSync(platform.stores.dbPath('acme')).includes(secret)).toBe(false)
  })

  test('in metadata mode two different prompts are still two events', async () => {
    settings({ content: 'metadata' })
    const timestamp = Date.now()
    for (const prompt of ['one', 'two']) {
      await call(t['acme.ingest'], '/api/events', {
        body: event({ timestamp, payload: { prompt } }),
      })
    }
    const rows = await json(call(t['acme.admin'], '/api/sessions/same-session/events'))
    expect(rows).toHaveLength(2)
    expect(JSON.stringify(rows)).not.toMatch(/one|two/)
  })

  test('reading a session never changes it', async () => {
    const end = Date.now()
    await call(t['acme.ingest'], '/api/events', {
      body: event({ hookName: 'SessionEnd', timestamp: end, flags: { stopsSession: true } }),
    })
    const session = () => json(call(t['acme.viewer'], '/api/sessions/same-session'))
    const before = await session()
    await call(t['acme.viewer'], '/api/sessions/same-session/events?hookName=UserPromptSubmit')
    await call(t['acme.viewer'], '/api/sessions/same-session/events')
    expect(await session()).toEqual(before)
    expect(before.status).toBe('ended')
    await call(t['acme.ingest'], '/api/events', { body: event({ timestamp: end + 1000 }) })
    expect((await session()).status).toBe('active')
  })
})

describe('first start', () => {
  test('writes one operator token to a private file and never prints it', () => {
    const fresh = mkdtempSync(join(tmpdir(), 'observe-ai-boot-'))
    const p = new Platform({ dataDir: fresh })
    const lines: string[] = []
    p.bootstrap((l) => lines.push(l))
    p.bootstrap((l) => lines.push(l))
    const file = join(fresh, 'operator-token')
    const value = readFileSync(file, 'utf8').trim()
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(p.control.authenticateToken(value)?.role).toBe('operator')
    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain(value)
    p.close()
    rmSync(fresh, { recursive: true })
  })

  test('adopts the tokens of a local install, and a revoked one stays revoked', () => {
    const fresh = mkdtempSync(join(tmpdir(), 'observe-ai-boot-'))
    const [op, ingest] = [generateToken(), generateToken()]
    writeFileSync(
      join(fresh, 'credentials.json'),
      JSON.stringify({ tenant: 'default', operatorToken: op.token, ingestToken: ingest.token }),
    )
    const p = new Platform({ dataDir: fresh })
    p.bootstrap()
    expect(p.control.authenticateToken(ingest.token)).toMatchObject({
      role: 'ingest',
      tenantId: 'default',
    })
    p.control.revokeToken(ingest.id, 'default')
    p.bootstrap()
    expect(p.control.authenticateToken(ingest.token)).toBeNull()
    p.close()
    rmSync(fresh, { recursive: true })
  })
})

describe('event stream', () => {
  let server: Server
  let stop: () => void
  beforeEach(async () => {
    server = createServer(getRequestListener(app.fetch))
    stop = attachWebSocket(server, platform)
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  })
  afterEach(() => {
    stop()
    server.closeAllConnections()
    server.close()
  })

  const port = () => (server.address() as AddressInfo).port
  function open(headers: Record<string, string>, query = '') {
    const ws = new WebSocket(`ws://127.0.0.1:${port()}/api/events/stream${query}`, { headers })
    const got: string[] = []
    ws.on('message', (m) => got.push(m.toString()))
    const status = new Promise<number>((done) => {
      ws.on('open', () => done(101))
      ws.on('unexpected-response', (_q, res) => done(res.statusCode ?? 0))
      ws.on('error', () => {})
    })
    const closed = new Promise<number>((done) => ws.on('close', done))
    return { ws, got, status, closed }
  }
  const as = (tok: string) => ({ Authorization: `Bearer ${tok}` })
  const settle = () => new Promise((done) => setTimeout(done, 60))

  test('over a real socket: an empty DELETE works, a text body does not', async () => {
    const url = `http://127.0.0.1:${port()}/api/data`
    const Authorization = `Bearer ${t['acme.admin']}`
    const send = async (init: RequestInit) =>
      (await fetch(url, { method: 'DELETE', ...init })).status
    expect(await send({ headers: { Authorization } })).toBe(200)
    expect(
      await send({ headers: { Authorization, 'Content-Type': 'text/plain' }, body: '{}' }),
    ).toBe(415)
  })

  test('a handshake needs a credential that may read this tenant', async () => {
    const own = `http://127.0.0.1:${port()}`
    const login = await call(null, '/api/auth/login', { body: { token: t['acme.viewer'] } })
    const Cookie = login.headers.get('set-cookie')!.split(';')[0]
    const cases: Array<[number, Record<string, string>, string?]> = [
      [101, as(t['acme.viewer'])],
      [101, { Cookie, Origin: own }],
      [403, { Cookie, Origin: 'http://localhost:3000' }],
      [403, { Cookie }],
      [401, { Origin: own }],
      [401, as('oai_nope')],
      [403, as(t['acme.ingest'])],
      [403, as(t['acme.viewer']), '?tenant=globex'],
      [400, as(t.operator)],
      [101, as(t.operator), '?tenant=acme'],
      [403, as(t.operator), '?tenant=nobody'],
    ]
    for (const [want, headers, query] of cases) {
      const { ws, status } = open(headers, query)
      expect([query, headers.Origin, await status]).toEqual([query, headers.Origin, want])
      ws.terminate()
    }
  })

  test('a client hears its own tenant only, even on the same session id', async () => {
    const [a, b] = [open(as(t['acme.viewer'])), open(as(t['globex.viewer']))]
    await Promise.all([a.status, b.status])
    for (const c of [a, b])
      c.ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'same-session' }))
    await settle()
    await seedBoth()
    await settle()
    expect(a.got.join()).toContain('private to acme')
    expect(a.got.join()).not.toContain('globex')
    expect(b.got.join()).toContain('private to globex')
    expect(b.got.join()).not.toContain('acme')
  })

  test('revoking a token closes the streams it opened', async () => {
    const { status, closed } = open(as(t['acme.viewer']))
    expect(await status).toBe(101)
    const id = t['acme.viewer'].split('_')[1]
    await call(t['acme.admin'], `/api/tenant/tokens/${id}`, { method: 'DELETE' })
    expect(await closed).toBe(4401)
  })
})
