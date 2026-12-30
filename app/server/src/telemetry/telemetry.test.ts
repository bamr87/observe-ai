// The four telemetry routes, asked through the app as two tenants. The stores
// answer from fixtures.json, through a stand-in for fetch.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../app'
import { config } from '../config'
import { Platform } from '../platform/platform'
import type { Role } from '../platform/permissions'
import { clean, cleanText, MAX_FIELD_CHARS } from './clean'
import { LOG_FIELDS } from './logs'
import { IDENTITY_LABELS } from './promql'
import { MAX_OPEN_QUESTIONS } from './routes'
import { LOG_DATASETS, OPERATOR_DATASETS } from './scope'
import { MAX_ANSWER_BYTES } from './stores'

// Built here, so that nothing shaped like a token is in the repository.
const GHP = 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0'.repeat(2)
const SKANT = 'sk-' + 'ant-api03-' + 'Zx9_'.repeat(8)
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ4In0', 'c2lnbmF0dXJl'].join('.')
const EMAIL = 'someone@example.com'
const SID = '0b6c1f2e-1111-4a2b-9c3d-123456789abc'
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736'
const TEN = Date.UTC(2026, 10, 15, 10) / 1000
const X = 'claude_code_session_count_total'

const FX = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures.json'), 'utf8')
    .replaceAll('__GHP__', GHP)
    .replaceAll('__SKANT__', SKANT)
    .replaceAll('__JWT__', JWT),
)

interface Call {
  url: URL
  body: any
  headers: Record<string, string>
}
let calls: Call[]
/** What the stores answer: a document, a Response, or a function that throws. */
type Store = (call: Call) => unknown
const answerWith = (store: Store) =>
  vi.stubGlobal('fetch', async (url: string, init: any = {}) => {
    const call = {
      url: new URL(url),
      body: init.body && JSON.parse(init.body),
      headers: init.headers,
    }
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.redirect).toBe('error')
    calls.push(call)
    const said = await store(call)
    return said instanceof Response ? said : Response.json(said)
  })

/** Phoenix with a project for each tenant, and one whose name only looks like acme's. */
const PROJECTS = [
  { id: 'P1', name: 'acme/claude-code' },
  { id: 'P2', name: 'globex/claude-code' },
  { id: 'P3', name: 'globex-acme/claude-code' },
  { id: 'P4', name: 'globex/acme/claude-code' },
  { id: 'P5', name: 'default' },
]
const phoenix =
  (pages: Record<string, unknown> = {}): Store =>
  ({ url }) => {
    if (url.pathname === '/v1/projects') return { data: PROJECTS, next_cursor: null }
    if (url.pathname.startsWith('/v1/sessions/')) return pages.session ?? sessionRecord
    return url.pathname.endsWith('/spans')
      ? (pages.spans ?? FX.phoenix.spans)
      : (pages.traces ?? FX.phoenix.traces)
  }
const sessionRecord = {
  data: {
    id: 'UHJvamVjdFNlc3Npb246NQ==',
    session_id: SID,
    traces: [{ trace_id: 'foreign' }, { trace_id: 'mine' }],
  },
}
const everyStore: Store = (call) => {
  if (call.url.host === 'prom') return FX.prometheus.vector
  if (call.url.host === 'es') return call.body.aggs ? FX.usage : FX.elasticsearch.search
  return phoenix()(call)
}

let dir: string
let platform: Platform
let app: ReturnType<typeof createApp>
const tokens: Record<string, string> = {}
const before = { ...config.telemetry }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'observe-ai-telemetry-'))
  platform = new Platform({ dataDir: dir })
  const token = (tenantId: string | null, role: Role) =>
    platform.control.createToken({ tenantId, role, name: role }).token
  for (const id of ['acme', 'globex']) {
    platform.control.createTenant({ id })
    for (const role of ['viewer', 'ingest'] as Role[]) tokens[`${id}.${role}`] = token(id, role)
  }
  tokens.operator = token(null, 'operator')
  tokens.monitor = token(null, 'monitor')
  app = createApp(platform)
  Object.assign(config.telemetry, {
    prometheusUrl: 'http://prom',
    elasticsearchUrl: 'http://es',
    elasticsearchPassword: 'pw',
    phoenixUrl: 'http://phx',
    phoenixKey: '',
    phoenixKeyFile: '',
  })
  calls = []
  answerWith(everyStore)
})
afterEach(() => {
  platform.close()
  rmSync(dir, { recursive: true, force: true })
  Object.assign(config.telemetry, before)
  vi.unstubAllGlobals()
})

type Query = Record<string, string | number>
async function get(what: string, query: Query = {}, as = 'acme.viewer', headers = {}) {
  const search = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]))
  const res = await app.request(`/api/telemetry/${what}?${search}`, {
    headers: { Authorization: `Bearer ${tokens[as]}`, ...headers },
  })
  const text = await res.text()
  return { status: res.status, text, json: JSON.parse(text), headers: res.headers }
}
const metrics = (query: string, more: Query = {}) => get('metrics', { query, ...more })
/** The question is refused, with this in the reason, and no store hears of it. */
async function refused(what: string, query: Query, why = '') {
  calls = []
  const { status, json } = await get(what, query)
  expect([status, json.error?.code], JSON.stringify(query)).toEqual([422, 'BAD_QUERY'])
  expect(json.error.message).toContain(why)
  expect(calls).toEqual([])
}
const params = (n = -1) => calls.at(n)!.url.searchParams
const paths = () => calls.map((c) => decodeURIComponent(c.url.pathname))

describe('who may ask', () => {
  test('a reader, about its own tenant', async () => {
    for (const what of ['usage', 'metrics', 'logs', 'traces']) {
      const asked = { query: X }
      expect((await get(what, asked)).status, what).toBe(200)
      expect((await get(what, asked, 'acme.ingest')).status, what).toBe(403)
      expect((await get(what, asked, 'monitor')).status, what).toBe(403)
      const other = await get(what, asked, 'acme.viewer', { 'X-Observe-Tenant': 'globex' })
      expect(other.status, what).toBe(403)
      expect((await get(what, asked, 'operator')).status, what).toBe(400)
      const named = await get(what, asked, 'operator', { 'X-Observe-Tenant': 'globex' })
      expect(named.status, what).toBe(200)
    }
  })

  test('every request to a store names the tenant of the token and no other', async () => {
    for (const [mine, theirs] of [
      ['acme', 'globex'],
      ['globex', 'acme'],
    ]) {
      const as = `${mine}.viewer`
      // Words that a careless route might listen to.
      const evil = {
        tenant: theirs,
        index: 'logs-observe.*',
        project: 'P2',
        'X-Observe-Tenant': '',
      }
      calls = []
      await get('usage', evil, as)
      await get('metrics', { query: `rate(${X}[5m]) or claude_code_x`, ...evil }, as)
      await get('logs', evil, as)
      const questions: Query[] = [
        { trace_id: TRACE },
        { session: SID },
        { session: SID, group: 'trace' },
        {},
      ]
      for (const q of questions) {
        await get('traces', { ...q, ...evil }, as)
      }
      expect(calls.length).toBeGreaterThan(15)
      for (const { url, body } of calls) {
        const at = decodeURIComponent(url.pathname)
        if (url.host === 'prom') {
          const query = url.searchParams.get('query')!
          const selectors = query.match(/claude_code_\w+|__name__=~/g)!.length
          expect(query.split(`tenant="${mine}"`).length - 1).toBe(selectors)
          expect(query).not.toContain(theirs)
        } else if (url.host === 'es') {
          for (const name of at.split('/')[1].split(',')) {
            expect(name).toMatch(new RegExp(`^logs-observe\\.[a-z]+-${mine}$`))
          }
          expect(body.query.bool.filter[0]).toEqual({ term: { 'observe.tenant': mine } })
        } else if (at !== '/v1/projects' && at !== `/v1/sessions/${SID}`) {
          expect(at).toMatch(mine === 'acme' ? /^\/v1\/projects\/P1\// : /^\/v1\/projects\/P[24]\//)
        }
      }
    }
  })

  test('a tenant has a few questions at a time, and the others keep theirs', async () => {
    let open = () => {}
    const gate = new Promise<void>((done) => (open = done))
    answerWith(async (call) => {
      await gate
      return everyStore(call)
    })
    const waiting = Array.from({ length: MAX_OPEN_QUESTIONS }, () => metrics(X))
    await vi.waitFor(() => expect(calls).toHaveLength(MAX_OPEN_QUESTIONS))
    const over = await metrics(X)
    expect([over.status, over.headers.get('Retry-After')]).toEqual([429, '1'])
    const other = get('metrics', { query: X }, 'globex.viewer')
    open()
    expect((await other).status).toBe(200)
    expect((await Promise.all(waiting)).map((r) => r.status)).toEqual(waiting.map(() => 200))
    // Every way out gives the place back.
    for (let i = 0; i < MAX_OPEN_QUESTIONS + 1; i++) await refused('metrics', { query: 'up' })
    expect((await metrics(X)).status).toBe(200)
  })
})

describe('a store that is not there', () => {
  const down = (code: string) => () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code }) })
  }
  const all: Array<[string, string, Query]> = [
    ['metrics', 'prometheus', { query: X }],
    ['logs', 'elasticsearch', {}],
    ['traces', 'phoenix', {}],
  ]

  test('is an answer, not a failure', async () => {
    for (const code of ['ENOTFOUND', 'ECONNREFUSED']) {
      answerWith(down(code))
      for (const [what, store, query] of all) {
        const { status, json } = await get(what, query)
        expect(status).toBe(200)
        expect(json).toEqual({ available: false, reason: `${store} does not answer (${code})` })
      }
    }
    Object.assign(config.telemetry, { prometheusUrl: '', elasticsearchUrl: '', phoenixUrl: '' })
    calls = []
    for (const [what, store, query] of all) {
      const { json } = await get(what, query)
      expect(json.reason).toBe(`${store} is not part of this installation`)
    }
    expect(calls).toEqual([])
  })

  test('is given ten seconds, and stops working when we stop waiting', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    for (const [what, , query] of all) await get(what, query)
    await metrics(X, { start: '1h' })
    expect(new Set(timeout.mock.calls.flat())).toEqual(new Set([10_000]))
    expect(params().get('timeout')).toBe('10s')
    expect(calls.find((c) => c.body)!.body.timeout).toBe('10s')
    answerWith(() => {
      throw new DOMException('late', 'TimeoutError')
    })
    expect((await metrics(X)).json.reason).toBe('prometheus does not answer (nothing for 10 s)')
  })

  test('one that refuses us, breaks, or sends a page instead of data', async () => {
    const key = 'phx-' + 'k'.repeat(24)
    config.telemetry.phoenixKey = key
    answerWith(() => Response.json(FX.phoenix.unauthorized, { status: 401 }))
    const { json, text } = await get('traces')
    expect(json).toEqual({ available: false, reason: 'phoenix answered 401: Unauthorized' })
    expect(calls[0].headers.authorization).toBe(`Bearer ${key}`)
    expect(text).not.toContain(key)
    answerWith(() => new Response('<!doctype html>', { status: 502 }))
    expect((await metrics(X)).json.reason).toBe('prometheus answered 502: no reason given')
    answerWith(() => new Response('<!doctype html>'))
    expect((await metrics(X)).json.reason).toContain('something other than JSON')
    answerWith(() => ({ status: 'error' }))
    expect((await metrics(X)).json.available).toBe(false)
  })

  test('one that sends too much is not read to the end', async () => {
    let sent = 0
    const megabyte = new Uint8Array(1024 ** 2).fill(32)
    answerWith(
      () =>
        new Response(
          new ReadableStream({
            pull(to) {
              sent++
              to.enqueue(megabyte)
            },
          }),
        ),
    )
    const { status, json } = await metrics(X)
    expect([status, json.error.message]).toEqual([422, 'the answer is over 8 MB; ask for less'])
    expect(sent).toBeLessThan(MAX_ANSWER_BYTES / 1024 ** 2 + 4)
  })

  test('the credentials that are sent', async () => {
    const file = join(dir, 'phoenix-read')
    config.telemetry.phoenixKeyFile = file
    await get('traces')
    expect(calls[0].headers.authorization).toBeUndefined()
    writeFileSync(file, 'made-later\n')
    await get('traces')
    expect(calls.at(-1)!.headers.authorization).toBe('Bearer made-later')
    await get('logs')
    const basic = Buffer.from('observe_reader:pw').toString('base64')
    expect(calls.at(-1)!.headers.authorization).toBe(`Basic ${basic}`)
    await metrics(X)
    expect(calls.at(-1)!.headers.authorization).toBeUndefined()
  })
})

describe('metrics', () => {
  test('an instant vector', async () => {
    answerWith(() => FX.prometheus.vector)
    const { json } = await metrics('claude_code_token_usage_tokens_total', {
      end: '2026-11-15T10:00:00Z',
    })
    expect(calls[0].url.pathname).toBe('/api/v1/query')
    expect(Number(params().get('time'))).toBe(TEN)
    expect(json).toMatchObject({
      available: true,
      query: 'claude_code_token_usage_tokens_total',
      metrics: ['claude_code_token_usage_tokens_total'],
      result_type: 'vector',
      time: '2026-11-15T10:00:00+00:00',
      cost_label: 'API-equivalent (estimate)',
      series_total: 2,
      truncated: false,
    })
    expect(json.series[0]).toEqual({
      metric: {
        model: 'claude-opus-5',
        session_id: SID,
        type: 'cacheRead',
        app_version: '2.1.300',
      },
      value: [1763200000.123, '10130'],
    })
  })

  test('a range has at most 500 points', async () => {
    answerWith(() => FX.prometheus.matrix)
    const cost = 'claude_code_cost_usage_USD_total'
    const { json } = await metrics(cost, { start: 'now-30d', step: '1s' })
    expect(calls[0].url.pathname).toBe('/api/v1/query_range')
    expect(Number(params().get('step'))).toBeGreaterThanOrEqual((30 * 86_400) / 500)
    expect(json.series[0].values.at(-1)).toEqual([1763200000, '0.1015'])
    const hour = await metrics(cost, {
      start: '2026-11-15T09:00:00Z',
      end: '2026-11-15T10:00:00Z',
      step: '5m',
    })
    expect([params().get('step'), hour.json.step_s]).toEqual(['300', 300])
    await refused('metrics', { query: X, start: 'now-31d' }, '30')
    await refused('metrics', { query: X, start: '1h', end: '2h' }, 'empty')
    await refused('metrics', { query: X, start: '1h', step: 'often' }, 'not a duration')
    await refused('metrics', {}, 'empty')
    await refused('metrics', { query: 'x'.repeat(2001) }, '2000')
  })

  test('a scalar', async () => {
    answerWith(() => FX.prometheus.scalar)
    const { json } = await metrics(`scalar(sum(${X}))`)
    expect([json.value, json.series]).toEqual([[1763200000.123, '2'], []])
  })

  test('at most 200 series', async () => {
    const result = Array.from({ length: 250 }, (_, i) => ({
      metric: { session_id: `s${i}`, user_email: EMAIL },
      value: [1, String(i)],
    }))
    answerWith(() => ({ status: 'success', data: { resultType: 'vector', result } }))
    const { json } = await metrics(X)
    expect([json.series.length, json.series_total, json.truncated]).toEqual([200, 250, true])
  })

  test('no label says who it was', async () => {
    answerWith(() => FX.prometheus.vector)
    const { json } = await metrics(X)
    const labels = json.series.flatMap((s: any) => Object.keys(s.metric))
    expect(labels).toContain('model')
    expect(labels.filter((l: string) => IDENTITY_LABELS.has(l))).toEqual([])
  })

  test("what Prometheus says about a bad query comes without anybody's labels", async () => {
    const error =
      'found duplicate series for the match group {a="}"} on the right side: ' +
      `[{user_account_uuid="8f0e7d6c", user_email="${EMAIL}"}, {b="}"}];many-to-many`
    answerWith(() => Response.json({ status: 'error', error }, { status: 422 }))
    const { status, json } = await metrics(X)
    expect(status).toBe(422)
    expect(json.error.message).toBe(
      'prometheus refused the query: found duplicate series for the match group {…}];many-to-many',
    )
  })
})

describe('logs', () => {
  test('whole stream names: an id that ends like another finds nothing of it', async () => {
    await get('logs', { repo: 'acme/app', text: 'error' })
    const streams = decodeURIComponent(calls[0].url.pathname).split('/')[1]
    expect(streams).toBe(LOG_DATASETS.map((d) => `logs-observe.${d}-acme`).join())
    expect(streams).not.toMatch(/[*?]|journal|triage/)
    expect((await get('logs')).json.index).toBe(streams)
  })

  test('every kind of log in the stack is either for tenants or for operators', () => {
    const at = join(import.meta.dirname, '../../../../stack/elasticsearch/templates')
    const known = readdirSync(at).flatMap(
      (f) => JSON.parse(readFileSync(join(at, f), 'utf8')).index_patterns,
    )
    expect(known.sort()).toEqual(
      [...LOG_DATASETS, ...OPERATOR_DATASETS].map((d) => `logs-observe.${d}-*`).sort(),
    )
  })

  test('hits are flat rows of listed fields, newest first', async () => {
    const { json } = await get('logs', {
      since: '2026-11-15T09:00:00Z',
      until: '2026-11-15T11:00:00Z',
    })
    const { body } = calls[0]
    expect(body.sort[0]['@timestamp'].order).toBe('desc')
    expect(body.query.bool.filter[1].range['@timestamp']).toEqual({
      gte: (TEN - 3600) * 1000,
      lt: (TEN + 3600) * 1000,
      format: 'epoch_millis',
    })
    expect(json.hits[0]).toMatchObject({
      index: '.ds-logs-observe.claude-acme-2026.11.15-000001',
      'event.action': 'api_request',
      'observe.repo': 'acme/app',
      'claude.model': 'claude-opus-5',
      'claude.cost_usd': 0.1015,
    })
    expect(json.hits[0]).not.toHaveProperty(['claude.tool_parameters'])
    expect(json.hits[2]['ci.run_id']).toBe(19400000001)
    expect(json).toMatchObject({ returned: 3, total: 3, total_relation: 'eq', truncated: false })
    const fields = new Set(json.hits.flatMap(Object.keys))
    expect([...fields].filter((f) => f !== 'index' && !LOG_FIELDS.includes(f as string))).toEqual(
      [],
    )
    expect(body._source.includes.join()).not.toContain('user')
    expect(body._source.excludes).toContain('user.*')
  })

  test('each filter becomes one clause', async () => {
    const { json } = await get('logs', {
      repo: 'acme/app',
      run: '19400000001',
      trace: TRACE.toUpperCase(),
      session: '0b6c1f2e',
      event: 'api_request',
      level: 'ERROR',
      text: '"push rejected" -warning',
    })
    const { filter, must } = calls[0].body.query.bool
    for (const clause of [
      { term: { 'observe.repo': 'acme/app' } },
      { term: { 'observe.project': 'acme/app' } },
      { term: { 'ci.run_id': 19400000001 } },
      { term: { 'trace.id': TRACE } },
      { prefix: { 'claude.session_id': '0b6c1f2e' } },
      { term: { 'event.action': 'api_request' } },
      { term: { 'log.level': 'error' } },
    ]) {
      expect(JSON.stringify(filter)).toContain(JSON.stringify(clause))
    }
    const text = must[0].simple_query_string
    expect([text.query, text.fields, text.default_operator]).toEqual([
      '"push rejected" -warning',
      ['message'],
      'and',
    ])
    expect(text.flags).not.toMatch(/ALL|FUZZY|SLOP|NEAR/)
    expect(json.filters).toMatchObject({ run: 19400000001, level: 'error', trace: TRACE })
  })

  test('a filter cannot name another stream, field or tenant', async () => {
    const bad: Query[] = [
      { run: '12 OR 1' },
      { level: 'loud' },
      { level: 'info,error' },
      { trace: 'not-hex' },
      { session: 'a"}' },
      { session: '*' },
      { repo: 'a b' },
      { repo: '*' },
      { repo: 'acme/app,globex/app' },
      { repo: '../globex/x/y' },
      { event: 'Api Request' },
      { event: '*' },
      { text: 'x'.repeat(201) },
      { since: 'yesterday' },
      { since: '1h', until: '2h' },
      { since: '31d' },
      { limit: 101 },
      { limit: 0 },
      { limit: '1e9' },
    ]
    for (const query of bad) await refused('logs', query)
    // Text is only ever looked for in the message, whatever it looks like.
    await get('logs', { text: 'observe.tenant:globex | _index:* | *' })
    const [must] = calls[0].body.query.bool.must
    expect(must.simple_query_string.fields).toEqual(['message'])
  })

  test('at most 100 hits', async () => {
    const hits = Array(150).fill(FX.elasticsearch.search.hits.hits[0])
    answerWith(() => ({ hits: { total: { value: 150, relation: 'eq' }, hits } }))
    const { json } = await get('logs', { limit: 100 })
    expect(calls[0].body.size).toBe(100)
    expect([json.returned, json.total, json.truncated]).toEqual([100, 150, true])
  })

  test('a query that Elasticsearch refuses is the fault of who asked', async () => {
    answerWith(() => Response.json(FX.elasticsearch.bad_query, { status: 400 }))
    const { status, json } = await get('logs', { text: 'a' })
    expect(status).toBe(422)
    expect(json.error.message).toContain('unknown token')
  })
})

describe('traces', () => {
  beforeEach(() => answerWith(phoenix()))

  test('a trace is its spans', async () => {
    const { json, text } = await get('traces', { trace_id: TRACE.toUpperCase() })
    expect(paths()).toEqual(['/v1/projects', '/v1/projects/P1/spans'])
    expect(params().get('trace_id')).toBe(TRACE)
    expect(json).toMatchObject({
      available: true,
      mode: 'trace',
      projects: ['acme/claude-code'],
      returned: 3,
      more: false,
    })
    const [agent, llm, tool] = json.spans
    expect(agent).toMatchObject({ span_kind: 'AGENT', latency_ms: 4250, session: SID })
    expect(llm).toMatchObject({
      span_kind: 'LLM',
      model: 'claude-opus-5',
      status: 'OK',
      latency_ms: 2500,
      project: 'acme/claude-code',
      tokens: {
        prompt: 19765,
        completion: 4,
        total: 19769,
        cache_read: 10130,
        cache_write: 9633,
      },
    })
    // Phoenix may nest the attributes instead, and they read the same.
    expect(tool).toMatchObject({ tool: 'Bash', model: 'claude-opus-5', status: 'ERROR' })
    expect(text).not.toContain('8f0e7d6c-2222')
    expect(text).not.toContain(GHP)
  })

  test('a session is a filter with the id in quotes', async () => {
    const { json } = await get('traces', { session: SID, since: '7d' })
    expect(params().get('attribute')).toBe(`session.id:"${SID}"`)
    expect(params().get('order')).toBe('desc')
    expect(json.mode).toBe('session')
    const bad: Query[] = [
      { session: 'x" OR 1' },
      { session: '../projects' },
      { trace_id: 'abc' },
      { trace_id: `${TRACE}&limit=9` },
      { since: '2000h' },
      { limit: 51 },
      { slowest: 'yes' },
      { group: 'trace' },
      { group: 'project', session: SID },
    ]
    for (const query of bad) await refused('traces', query)
  })

  test('the traces of a session come from each own project, not from its record', async () => {
    const { json, text } = await get('traces', { session: SID, group: 'trace', limit: 1 })
    expect(paths()).toEqual(['/v1/projects', `/v1/sessions/${SID}`, '/v1/projects/P1/traces'])
    expect(params().get('session_identifier')).toBe(sessionRecord.data.id)
    expect(params().has('start_time')).toBe(false)
    expect(json).toMatchObject({ mode: 'session_traces', count: 2, returned: 1, more: true })
    expect(json.traces[0].trace_id).toBe(TRACE)
    expect(text).not.toContain('foreign')

    calls = []
    const none = () => Response.json({ detail: 'not found' }, { status: 404 })
    answerWith((c) => (c.url.pathname.startsWith('/v1/sessions') ? none() : phoenix()(c)))
    const unknown = await get('traces', { session: SID, group: 'trace' })
    expect(unknown.json).toMatchObject({ available: true, count: 0, traces: [], more: false })
  })

  test('the slowest', async () => {
    const { json } = await get('traces', { slowest: 'true', limit: 2 })
    expect(paths().at(-1)).toBe('/v1/projects/P1/traces')
    expect(['sort', 'order', 'limit'].map((p) => params().get(p))).toEqual([
      'latency_ms',
      'desc',
      '2',
    ])
    expect(json.traces[0]).toEqual({
      trace_id: TRACE,
      start_time: '2026-11-15T10:00:00+00:00',
      latency_ms: 90_000,
      tokens: { prompt: 39530, completion: 812, total: 40342 },
      project: 'acme/claude-code',
    })
    expect([json.mode, json.more]).toEqual(['slowest', true])
    await get('traces')
    expect(params().get('sort')).toBe('start_time')
  })

  test('several projects of one tenant read as one', async () => {
    const at = (n: number) => `2026-11-15T10:00:0${n}.000500Z`
    const page = (times: number[]) => ({
      data: times.map((n) => ({ trace_id: `t${n}`, start_time: at(n), end_time: at(9) })),
      next_cursor: null,
    })
    answerWith((c) => {
      const [, id] = /projects\/(P\d)/.exec(c.url.pathname) ?? []
      return id ? page(id === 'P2' ? [1, 3] : [2, 4]) : phoenix()(c)
    })
    const { json } = await get('traces', { limit: 3 }, 'globex.viewer')
    expect(json.projects).toEqual(['globex/claude-code', 'globex/acme/claude-code'])
    expect(json.traces.map((t: any) => t.trace_id)).toEqual(['t4', 't3', 't2'])
    expect(json.more).toBe(true)
  })

  test('at most 50 rows', async () => {
    const data = Array(60).fill(FX.phoenix.spans.data[1])
    answerWith(phoenix({ spans: { data, next_cursor: 'x' } }))
    const { json } = await get('traces', { session: SID, limit: 50 })
    expect([params().get('limit'), json.returned, json.more]).toEqual(['50', 50, true])
  })

  test('a tenant without a project has no traces, and Phoenix is not asked for any', async () => {
    answerWith((c) => (c.url.pathname === '/v1/projects' ? { data: PROJECTS.slice(1) } : undefined))
    const { json } = await get('traces', { trace_id: TRACE })
    expect(json).toMatchObject({ available: true, projects: [], spans: [], returned: 0 })
    expect(calls).toHaveLength(1)
  })
})

describe('usage', () => {
  const counters: Record<string, unknown[]> = {
    'count by (__name__)': [
      { metric: { __name__: X }, value: [0, '1'] },
      { metric: { __name__: 'claude_code_cost_usage_USD_total' }, value: [0, '1'] },
    ],
    token_usage: [
      { metric: { type: 'output', model: 'm1' }, value: [0, '4'] },
      { metric: { type: 'cacheRead', model: 'm1' }, value: [0, '10130'] },
      { metric: { type: 'input', model: 'm1' }, value: [0, '0'] },
    ],
    cost_usage: [{ metric: { model: 'm1' }, value: [0, '0.1015'] }],
    session_count: [{ metric: {}, value: [0, '1'] }],
  }
  const stores: Store = ({ url, body }) => {
    if (body) return FX.usage
    const query = url.searchParams.get('query')!
    const hit = Object.keys(counters).find((k) => query.includes(k))
    return {
      status: 'success',
      data: { resultType: 'vector', result: hit ? counters[hit] : [] },
    }
  }

  test('counters with their totals, and cost by its proper name', async () => {
    answerWith(stores)
    const { json } = await get('usage', { window: '1h' })
    expect(json).toMatchObject({
      available: true,
      cost_label: 'API-equivalent (estimate)',
      sources: { prometheus: { available: true }, elasticsearch: { available: true } },
      series: ['claude_code_cost_usage_USD_total', X],
    })
    const { metrics } = json
    expect(metrics.window).toBe('1h')
    expect(metrics.totals).toEqual({
      sessions: 1,
      commits: 0,
      pull_requests: 0,
      active_time_s: 0,
      tokens: 10134,
      lines_of_code: 0,
      tool_decisions: 0,
      cost_usd_api_equivalent: 0.1015,
    })
    expect(metrics.cost).toEqual({
      label: 'API-equivalent (estimate)',
      by_model: [{ model: 'm1', value: 0.1015 }],
    })
    expect(metrics.tokens).toEqual([
      { type: 'cacheRead', model: 'm1', value: 10130 },
      { type: 'output', model: 'm1', value: 4 },
    ])
    const asked = calls.map((c) => c.url.searchParams.get('query')).join('\n')
    expect(asked).toContain(`{tenant="acme"}[1h] anchored))`)
  })

  test('events without a name, an address or a whole session id', async () => {
    answerWith(stores)
    const { json, text } = await get('usage', { limit: 5, session: 'abcdef12' })
    expect(json.events).toMatchObject({
      window: '24h',
      index: 'logs-observe.claude-acme',
      counts: { api_request: 1 },
      recent: [{ event: 'api_request', session: 'abcdef12', model: 'm1', cost_usd: 0.1 }],
      sessions: [
        {
          session: 'abcdef12',
          api_requests: 1,
          cost_usd_api_equivalent: 0.1,
          tokens: { input: 2, output: 4, cache_read: 10130, cache_creation: 9633 },
          models: ['m1'],
        },
      ],
    })
    expect(text).not.toContain(EMAIL)
    expect(text).not.toContain('abcdef12-3456')
    const { filter } = calls.find((c) => c.body)!.body.query.bool
    expect(filter).toContainEqual({ prefix: { 'claude.session_id': 'abcdef12' } })
  })

  test('a window or session it does not know is refused', async () => {
    await refused('usage', { window: '30d' }, 'window')
    await refused('usage', { session: 'a b"}' }, 'session')
    await refused('usage', { limit: 101 }, 'limit')
  })

  test('without one store the other still answers', async () => {
    answerWith((c) => {
      if (c.body) return stores(c)
      throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } })
    })
    const { status, json } = await get('usage')
    const why = 'prometheus does not answer (ENOTFOUND)'
    expect(status).toBe(200)
    expect(json.sources).toEqual({
      prometheus: { available: false, reason: why },
      elasticsearch: { available: true },
    })
    expect([json.available, json.series.error, json.metrics.sessions.error]).toEqual([
      true,
      why,
      why,
    ])
    expect(json.metrics.totals.sessions).toBeNull()
    expect(json.events.counts).toEqual({ api_request: 1 })
    Object.assign(config.telemetry, { prometheusUrl: '', elasticsearchUrl: '' })
    expect((await get('usage')).json.available).toBe(false)
  })
})

describe('what text looks like on the way out', () => {
  test('secrets and addresses are masked in every answer', async () => {
    const { text } = await get('logs', { since: '2h' })
    for (const secret of [GHP, SKANT, JWT.slice(0, 20), EMAIL, 'abcdefghijklmnop0123456789']) {
      expect(text).not.toContain(secret)
    }
    for (const kind of ['github-token', 'anthropic-key', 'jwt', 'email', 'credential']) {
      expect(text).toContain(`[redacted:${kind}]`)
    }
    const echoed = await metrics(`${X}{type="${GHP}"}`)
    expect(echoed.text).not.toContain(GHP)
  })

  test('a secret that lies on the cut is masked whole', () => {
    for (let back = 0; back < GHP.length + 4; back++) {
      const text = 'x'.repeat(MAX_FIELD_CHARS - back) + ' ' + GHP + ' after-the-cut'.repeat(20_000)
      const out = cleanText(text)
      expect(out, String(back)).not.toContain(GHP.slice(0, 6))
      expect(out).not.toContain('after-the-cut')
      expect(out.endsWith('…[cut]')).toBe(true)
    }
    const shrunk = cleanText((SKANT + ' ').repeat(60) + 'after-the-cut')
    expect(shrunk).toContain('[redacted:anthropic-key]')
    expect(shrunk).not.toContain('after-the-cut')
    const address = 'x'.repeat(MAX_FIELD_CHARS - 9) + ' ' + EMAIL + ' '.repeat(50)
    expect(cleanText(address)).not.toContain('someone')
  })

  test('addresses, and text that is none', () => {
    expect(cleanText(`to <${EMAIL}>, a.b+c@mail.example.co.uk.`)).toBe(
      'to <[redacted:email]>, [redacted:email].',
    )
    for (const same of ['@types/node', 'a @ b', 'user@localhost', 'x@y']) {
      expect(cleanText(same)).toBe(same)
    }
  })

  test('an answer full of hostile text takes a moment', () => {
    const shapes = ['a', '0123456789abcdef', 'eyJ-', 'x.', 'a@', EMAIL, 'a@b.', 'secret=', 'sk-']
    const started = performance.now()
    for (const s of shapes) {
      const out = cleanText(s.repeat(Math.ceil(1_000_000 / s.length)))
      expect(out.length).toBeLessThan(MAX_FIELD_CHARS * 3)
    }
    expect(performance.now() - started).toBeLessThan(300)
  })

  test('a key called __proto__ is an ordinary key', () => {
    const value = JSON.parse('{"__proto__": {"a": 1}}')
    expect(JSON.stringify(clean(value))).toBe('{"__proto__":{"a":1}}')
  })
})
