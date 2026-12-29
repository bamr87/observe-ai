// What a hostile or careless caller can do to the others: one test for each hole
// that the security review of 1.0.0-alpha.1 found.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getRequestListener } from '@hono/node-server'
import { WebSocket } from 'ws'
import { createApp } from '../app'
import { config } from '../config'
import { attachWebSocket } from '../websocket'
import { getConsumerCount, heartbeat } from '../consumer-tracker'
import type { SqliteAdapter } from '../storage/sqlite-adapter'
import { CHANGES_PER_MINUTE, Platform } from './platform'
import type { Role } from './permissions'
import { hashSecret, parseToken, proofOf } from './tokens'

let dir: string
let platform: Platform
let app: ReturnType<typeof createApp>
let server: Server
let stop: () => void
const t: Record<string, string> = {}

const token = (tenantId: string | null, role: Role) =>
  platform.control.createToken({ tenantId, role, name: `${tenantId}-${role}` }).token
const newTenant = (id: string) => {
  platform.createTenant({ id })
  for (const role of ['admin', 'member', 'viewer', 'ingest'] as Role[]) {
    t[`${id}.${role}`] = token(id, role)
  }
}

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
  sessionId: 's',
  agentId: 's',
  hookName: 'UserPromptSubmit',
  timestamp: Date.now(),
  payload: { prompt: 'hello' },
  ...over,
})
const post = (as: string, over: Record<string, unknown> = {}) =>
  call(as, '/api/events', { body: event(over) })

const port = () => (server.address() as AddressInfo).port

/** A request whose headers arrive now, and whose body arrives when finish() is called. */
function held(as: string, path: string, body: unknown) {
  const bytes = Buffer.from(JSON.stringify(body))
  const socket = connect(port(), '127.0.0.1')
  let answer = ''
  socket.on('data', (d) => (answer += d))
  socket.on('error', () => {})
  const closed = new Promise<void>((done) => socket.on('close', () => done()))
  socket.write(
    `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port()}\r\nConnection: close\r\n` +
      `Authorization: Bearer ${as}\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${bytes.length}\r\n\r\n`,
  )
  socket.write(bytes.subarray(0, 1))
  return {
    finish: async () => {
      socket.write(bytes.subarray(1))
      await closed
      return answer
    },
  }
}
const settle = () => new Promise((done) => setTimeout(done, 80))

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  dir = mkdtempSync(join(tmpdir(), 'observe-ai-abuse-'))
  platform = new Platform({ dataDir: dir })
  newTenant('acme')
  newTenant('globex')
  t.operator = token(null, 'operator')
  app = createApp(platform)
  server = createServer(getRequestListener(app.fetch))
  stop = attachWebSocket(server, platform)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
})
afterEach(() => {
  stop()
  server.closeAllConnections()
  server.close()
  platform.close()
  rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('deleting a tenant and making it again', () => {
  const remove = () =>
    call(t.operator, '/api/platform/tenants/acme?confirm=acme', { method: 'DELETE' })

  test('a slow request can neither stop the delete nor write into the next tenant', async () => {
    await post(t['acme.ingest'], { payload: { prompt: 'the old plan' } })
    const slow = held(t['acme.ingest'], '/api/events', event({ sessionId: 'late', agentId: 'l' }))
    await settle()

    const gone = await remove()
    expect(gone.status).toBe(200)
    expect((await json(gone)).movedTo).toContain('/deleted/acme-')
    newTenant('acme')
    expect(await slow.finish()).toMatch(/^HTTP\/1.1 401/)
    expect(await json(call(t['acme.viewer'], '/api/sessions/recent'))).toEqual([])
  })

  test('a request already at work finishes in the old file', async () => {
    await post(t['acme.ingest'])
    const lease = platform.stores.acquire('acme')
    expect((await remove()).status).toBe(200)
    newTenant('acme')
    await lease.store.upsertSession('late', null, null, null, 1)
    lease.release()
    expect(await json(call(t['acme.viewer'], '/api/sessions/recent'))).toEqual([])
    expect(existsSync(join(dir, 'tenants/acme/observe.db'))).toBe(true)
  })

  test('files left under the id are moved aside, not adopted', async () => {
    mkdirSync(join(dir, 'tenants/initech'), { recursive: true })
    writeFileSync(join(dir, 'tenants/initech/observe.db'), 'somebody else')
    const made = await call(t.operator, '/api/platform/tenants', { body: { id: 'initech' } })
    expect(made.status).toBe(201)
    expect(await json(call(token('initech', 'viewer'), '/api/sessions/recent'))).toEqual([])
    expect(readdirSync(join(dir, 'deleted'))[0]).toMatch(/^initech-/)
  })

  test('when the files cannot be moved, the tenant is still there', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(platform.stores, 'retire').mockImplementation(() => {
      throw new Error('EACCES')
    })
    expect((await remove()).status).toBe(500)
    expect((await call(t['acme.viewer'], '/api/projects')).status).toBe(200)
  })

  test("the next tenant does not see the last one's audit log", async () => {
    await call(t['acme.member'], '/api/sessions/customer-name', {
      method: 'PATCH',
      body: { slug: 'x' },
    })
    await remove()
    newTenant('acme')
    expect(await json(call(t['acme.admin'], '/api/tenant/audit'))).toEqual([])
    const all = JSON.stringify(await json(call(t.operator, '/api/platform/audit')))
    expect(all).toContain('customer-name')
    expect(all).toContain('DELETE /platform/tenants/acme')
  })
})

describe('a body', () => {
  test('is not waited for when the caller has no credential', async () => {
    // In chunks, so that no header says how much is coming.
    const stranger = connect(port(), '127.0.0.1')
    let answer = ''
    stranger.on('data', (d) => (answer += d))
    stranger.on('error', () => {})
    stranger.write(
      `POST /api/events HTTP/1.1\r\nHost: 127.0.0.1:${port()}\r\n` +
        'Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{"a"\r\n',
    )
    await settle()
    expect(answer).toMatch(/^HTTP\/1.1 401/)
    stranger.destroy()
  })

  test('has a size limit by what it is for', async () => {
    const pad = (n: number) => 'x'.repeat(n)
    const login = await call(null, '/api/auth/login', { body: { token: pad(5000) } })
    const form = await call(t['acme.member'], '/api/projects', { body: { name: pad(1100_000) } })
    const sent = await post(t['acme.ingest'], { payload: { text: pad(1100_000) } })
    expect([login.status, form.status, sent.status]).toEqual([413, 413, 201])
  })

  test('is refused when it arrives after the token was revoked', async () => {
    const slow = held(t['acme.admin'], '/api/tenant/tokens', { role: 'admin', name: 'back door' })
    await settle()
    platform.control.revokeToken(parseToken(t['acme.admin'])!.id, 'acme')
    expect(await slow.finish()).toMatch(/^HTTP\/1.1 401/)
    expect(platform.control.listTokens('acme').map((x) => x.name)).not.toContain('back door')
  })

  test('takes from a share of memory that each tenant has', () => {
    const MB = 1024 ** 2
    const first = platform.reserveBody('acme', 60 * MB)!
    expect(platform.reserveBody('acme', 10 * MB)).toBeNull()
    expect(platform.reserveBody('globex', 10 * MB)).not.toBeNull()
    first()
    expect(platform.reserveBody('acme', 100 * MB)).not.toBeNull()
  })
})

describe('what one tenant can use', () => {
  const settings = (s: object) => platform.control.updateTenant('acme', { settings: s })

  test('bytes a minute', async () => {
    settings({ maxBytesPerMinute: 3000 })
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    const big = (n: number) => post(t['acme.ingest'], { payload: { n, text: 'x'.repeat(2000) } })
    expect([(await big(1)).status, (await big(2)).status]).toEqual([201, 201])
    expect((await big(3)).status).toBe(429)
    // Refused from the headers alone: this body never arrives.
    const waiting = connect(port(), '127.0.0.1')
    waiting.write(
      `POST /api/events HTTP/1.1\r\nHost: 127.0.0.1:${port()}\r\nContent-Length: 9000000\r\n` +
        `Authorization: Bearer ${t['acme.ingest']}\r\nContent-Type: application/json\r\n\r\n`,
    )
    const line = await new Promise((done) => waiting.on('data', (d) => done(String(d))))
    expect(line).toMatch(/^HTTP\/1.1 429/)
    waiting.destroy()
    expect((await post(t['globex.ingest'])).status).toBe(201)
  })

  test('storage, by default too: nothing more goes in, and deleting makes room', async () => {
    expect(platform.control.getTenant('acme')!.settings.maxDbBytes).toBeGreaterThan(0)
    for (let i = 0; i < 40; i++) {
      await post(t['acme.ingest'], { payload: { i, text: 'x'.repeat(100_000) } })
    }
    settings({ maxDbBytes: 1_000_000 })
    const member = t['acme.member']
    expect((await call(member, '/api/projects', { body: { name: 'p' } })).status).toBe(507)
    expect((await post(t['acme.ingest'])).status).toBe(507)
    const gone = await call(t['acme.admin'], '/api/sessions/s', { method: 'DELETE' })
    expect((await json(gone)).deleted.events).toBe(40)
    expect((await call(member, '/api/projects', { body: { name: 'p' } })).status).toBe(201)
  })

  test('changes a minute', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    const rename = async (id: string) =>
      (await call(t[`${id}.member`], '/api/sessions/s', { method: 'PATCH', body: { slug: 'x' } }))
        .status
    for (let i = 0; i < CHANGES_PER_MINUTE; i++) await rename('acme')
    expect([await rename('acme'), await rename('globex')]).toEqual([429, 200])
  })

  test('long ids, names and paths', async () => {
    const long = 'x'.repeat(201)
    for (const bad of [
      { sessionId: long },
      { agentId: 'a\nforged log line' },
      { hookName: 7 },
      { cwd: `/${'d'.repeat(5000)}` },
      { _meta: { session: { metadata: { a: 'x'.repeat(70_000) } } } },
    ]) {
      expect([bad, (await post(t['acme.ingest'], bad)).status]).toEqual([bad, 400])
    }
    await post(t['acme.ingest'], { _meta: { session: { slug: long }, agent: { name: long } } })
    const { slug } = await json(call(t['acme.viewer'], '/api/sessions/s'))
    expect(slug).toHaveLength(200)
    const grow = (k: string) =>
      call(t['acme.member'], '/api/sessions/s/metadata', {
        method: 'PATCH',
        body: { [k]: 'x'.repeat(40_000) },
      })
    expect([(await grow('a')).status, (await grow('b')).status]).toEqual([200, 413])
  })

  test('consumers', async () => {
    const beat = (id: string) => call(t['acme.ingest'], '/api/consumer/heartbeat', { body: { id } })
    expect((await beat('x'.repeat(201))).status).toBe(400)
    for (let i = 0; i < 1500; i++) heartbeat(`c${i}`)
    expect(getConsumerCount()).toBe(1000)
  })

  test('filters: how many, and how much there is to compile', async () => {
    const make = async (patterns: string[]) =>
      (
        await call(t['acme.member'], '/api/filters', {
          body: {
            name: 'f',
            pillName: 'f',
            display: 'primary',
            combinator: 'and',
            patterns: patterns.map((regex) => ({ target: 'hook', regex })),
          },
        })
      ).status
    expect(await make(['a'.repeat(501)])).toBe(400)
    expect(await make(Array(21).fill('a'))).toBe(400)
    expect(await make(Array(3).fill('a'.repeat(400)))).toBe(400)
    expect(await make(['^ok$'])).toBe(201)
    const store = platform.stores.acquire('acme').store
    vi.spyOn(store, 'listFilters').mockResolvedValue(Array(200))
    expect(await make(['^ok$'])).toBe(409)
  })

  test('open streams, and an operator who opens one is on record', async () => {
    const open = (as: string, query = '') =>
      new Promise<number>((done) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port()}/api/events/stream${query}`, {
          headers: { Authorization: `Bearer ${as}` },
        })
        ws.on('open', () => done(101))
        ws.on('unexpected-response', (_q, res) => done(res.statusCode ?? 0))
        ws.on('error', () => {})
      })
    const before = config.maxStreamsPerTenant
    config.maxStreamsPerTenant = 2
    try {
      expect(await open(t.operator, '?tenant=acme')).toBe(101)
      const actions = platform.control.listAudit(platform.control.getTenant('acme')!)
      expect(actions.map((a) => a.action)).toEqual(['tenant.enter'])
      expect(await open(t['acme.viewer'])).toBe(101)
      expect(await open(t['acme.viewer'])).toBe(429)
      expect(await open(t['globex.viewer'])).toBe(101)
    } finally {
      config.maxStreamsPerTenant = before
    }
  })
})

describe('reading a large session', () => {
  let store: SqliteAdapter
  let release: () => void
  beforeEach(async () => {
    ;({ store, release } = platform.stores.acquire('acme'))
    await store.upsertSession('s', null, null, null, 1)
    await store.upsertAgent('a', 's', null, null, null)
    await store.upsertAgent('b', 's', null, null, null)
  })
  afterEach(() => release())
  const add = (n: number, payload: (i: number) => object) =>
    store['db'].transaction(() => {
      const insert = store['db'].prepare(
        `INSERT INTO events (agent_id, session_id, hook_name, timestamp, created_at, payload)
         VALUES (?, 's', 'Stop', ?, 1, ?)`,
      )
      // Many events share a time, so a cursor that forgot the id would lose some.
      for (let i = 0; i < n; i++) {
        insert.run(i % 100 ? 'a' : 'b', 1000 + Math.floor(i / 700), JSON.stringify(payload(i)))
      }
    })()

  async function pages(query = '') {
    const got: any[][] = []
    for (let cursor: string | null = ''; cursor !== null;) {
      const res = await call(
        t['acme.viewer'],
        `/api/sessions/s/events?x=1${query}${cursor && `&cursor=${cursor}`}`,
      )
      expect(res.status).toBe(200)
      got.push(await json(res))
      cursor = res.headers.get('x-next-cursor')
    }
    return got
  }

  test('comes in pages that lose and repeat nothing', async () => {
    add(6100, (i) => ({ i }))
    const got = await pages()
    expect(got.map((p) => p.length)).toEqual([2000, 2000, 2000, 100])
    expect(got.flat().map((e) => e.payload.i)).toEqual(Array.from({ length: 6100 }, (_, i) => i))
    expect((await pages('&limit=5000'))[0]).toHaveLength(2000)
    // Few matches: a page can be short, or empty, and still not be the last.
    expect((await pages('&agentId=b')).flat()).toHaveLength(61)
    expect((await pages('&since=1007')).flat()).toHaveLength(500)
  })

  test('ends a page by size as well', async () => {
    add(12, (i) => ({ i, text: 'x'.repeat(1_000_000) }))
    const got = await pages()
    expect(got.map((p) => p.length)).toEqual([4, 4, 4])
  })

  test('search takes the text as it is, and does not run away', async () => {
    add(1, () => ({ text: 'a'.repeat(200_000) }))
    add(3, (i) => ({ text: `Done 100% of part ${i}` }))
    const wild = encodeURIComponent(`${'a%'.repeat(6)}b`)
    const start = performance.now()
    expect((await pages(`&search=${wild}`)).flat()).toHaveLength(0)
    expect((await pages(`&search=${'a'.repeat(199)}b`)).flat()).toHaveLength(0)
    expect(performance.now() - start).toBeLessThan(1000)
    expect((await pages(`&search=${encodeURIComponent('done 100%')}`)).flat()).toHaveLength(3)
    const refused = async (query: string) =>
      (await call(t['acme.viewer'], `/api/sessions/s/events?${query}`)).status
    expect(await refused(`search=${'a'.repeat(201)}`)).toBe(400)
    expect(await refused('cursor=1;drop')).toBe(400)
    expect(await refused('offset=5')).toBe(400)
  })

  test('others are answered while it is deleted', async () => {
    add(6000, (i) => ({ i, text: 'x'.repeat(8000) }))
    let done = false
    const removal = Promise.resolve(
      call(t['acme.admin'], '/api/sessions/s', { method: 'DELETE' }),
    ).then((res) => ((done = true), res))
    let between = 0
    while (!done) {
      expect((await call(t['globex.viewer'], '/api/projects')).status).toBe(200)
      if (!done) between++
      await new Promise((next) => setImmediate(next))
    }
    expect(between).toBeGreaterThan(1)
    expect((await json(await removal)).deleted).toEqual({ events: 6000, agents: 2 })
  })
})

test('only one tenant can have transcripts read from the disk', async () => {
  const turnOn = (id: string) =>
    call(t.operator, `/api/platform/tenants/${id}`, {
      method: 'PATCH',
      body: { settings: { transcripts: true } },
    })
  expect((await turnOn('acme')).status).toBe(200)
  const second = await turnOn('globex')
  expect(second.status).toBe(400)
  expect((await json(second)).error.message).toContain('on for tenant acme')
  expect((await turnOn('acme')).status).toBe(200)
})

test('nobody signs in to a suspended tenant', async () => {
  platform.control.updateTenant('acme', { status: 'suspended' })
  const login = await call(null, '/api/auth/login', { body: { token: t['acme.admin'] } })
  expect(login.status).toBe(403)
  expect(login.headers.get('set-cookie')).toBeNull()
})

test('a browser session cannot renew itself', async () => {
  const login = await call(null, '/api/auth/login', { body: { token: t['acme.admin'] } })
  const headers = {
    Cookie: login.headers.get('set-cookie')!.split(';')[0],
    Origin: 'http://localhost',
    Host: 'localhost',
  }
  const code = (init: Init, as: string | null) => call(as, '/api/auth/code', { body: {}, ...init })
  expect((await code({ headers }, null)).status).toBe(403)
  expect((await code({}, t['acme.admin'])).status).toBe(200)
})

test('the server can show that it knows a token without saying anything about it', async () => {
  const { id, secret } = parseToken(t['acme.ingest'])!
  const nonce = 'ab'.repeat(16)
  const ask = (query: string) => call(null, `/api/auth/proof?${query}`)
  const res = await ask(`id=${id}&nonce=${nonce}`)
  expect(await json(res)).toEqual({ proof: proofOf(hashSecret(secret), nonce) })
  expect((await ask(`id=nobody&nonce=${nonce}`)).status).toBe(404)
  expect((await ask(`id=${id}&nonce=x`)).status).toBe(400)
})

test('the audit log has an end, and one tenant cannot push out the rows of another', () => {
  const { control } = platform
  const add = (tenantId: string | null, n: number) => {
    for (let i = 0; i < n; i++) {
      control.audit({ actor: 'x', role: 'admin', tenantId, action: `${i}`, target: null, ip: null })
    }
  }
  add('acme', 30)
  add('globex', 5)
  add(null, 5)
  expect(control.pruneAudit(1e9, 10)).toBe(20)
  const left = control.listAudit(undefined, 500)
  expect(left.filter((r) => r.tenantId === 'acme').map((r) => r.action)).toEqual(
    Array.from({ length: 10 }, (_, i) => `${29 - i}`),
  )
  expect(left).toHaveLength(20)
  expect(control.pruneAudit(-1000)).toBe(20)
})
