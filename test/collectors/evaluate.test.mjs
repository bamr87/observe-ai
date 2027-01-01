// evaluate.mjs. Each test is about one way in which a verdict could mislead:
// a small model's window read as a large one's, a session that keeps compacting
// read as healthy, or a second run that adds to the first one's verdicts.
import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  between,
  cacheReuse,
  contextPressure,
  evaluate,
  llmCall,
  phoenix,
  promptTokens,
  render,
  sessionAnnotations,
  sessionHealth,
  settings,
  spanAnnotations,
  toolOutcome,
} from '../../collectors/evaluate.mjs'

const EV = settings(['--context-windows', '{"qwen3-8b": 32768}'], {})

const span = (name, id, attributes = {}) => ({
  name,
  context: { span_id: id, trace_id: 't'.repeat(32) },
  attributes: { 'session.id': 's1', ...attributes },
})
const tool = (id, attributes) => span('claude_code.tool.execution', id, attributes)
const llm = (id, model, prompt, { cached = 0, ...more } = {}) =>
  span('claude_code.llm_request', id, {
    model,
    input_tokens: prompt - cached,
    cache_read_tokens: cached,
    cache_creation_tokens: 0,
    success: true,
    attempt: 1,
    ...more,
  })

describe('the verdicts', () => {
  it("measures a prompt against its own model's window", () => {
    const small = contextPressure(llm('a', 'qwen3-8b', 30_000), EV)
    const large = contextPressure(llm('b', 'claude-opus-5-6', 30_000), EV)
    expect(small).toEqual({
      label: 'overflow',
      score: 0.9155,
      explanation: "30000 prompt tokens of qwen3-8b's 32768-token window",
    })
    expect(large).toMatchObject({ label: 'ok', score: 0.03 })
    expect(contextPressure(llm('c', 'toString', 1000), EV).score).toBe(0.001)
    expect(contextPressure(tool('d'), EV)).toBeNull()
  })

  it('counts the cache as part of the prompt, both ways', () => {
    const a = { input_tokens: 10, cache_read_tokens: '900', cache_creation_tokens: 90 }
    expect(promptTokens(a)).toBe(1000)
    const reuse = cacheReuse(llm('a', 'claude-opus-5-6', 1000, { cached: 900 }))
    expect(reuse).toMatchObject({ label: 'high', score: 0.9 })
    expect(cacheReuse(llm('a', 'm', 0))).toBeNull()
  })

  it('judges tool calls and requests', () => {
    expect(toolOutcome(tool('t1', { success: 'true', tool_name: 'Read' }))).toEqual({
      label: 'ok',
      score: 1,
      explanation: 'Read succeeded',
    })
    expect(toolOutcome(tool('t2', { success: false, error_class: 'ENOENT' }))).toEqual({
      label: 'error',
      score: 0,
      explanation: 'ENOENT',
    })
    expect(toolOutcome(tool('t3'))).toBeNull() // nothing recorded, nothing said
    expect(llmCall(llm('l1', 'm', 10)).label).toBe('ok')
    expect(llmCall(llm('l2', 'm', 10, { attempt: 3 })).label).toBe('retried')
    expect(llmCall(llm('l3', 'm', 10, { success: 'false' })).label).toBe('failed')
  })

  it('calls a session that compacts again and again failing, however low its peak', () => {
    // Each compaction has just emptied the window, so the pressure never looks high.
    const calls = Array.from({ length: 7 }, (_, i) =>
      llm(`c${i}`, 'qwen3-8b', 8000, { query_source_safe: i % 2 ? 'compact' : 'main' }),
    )
    expect(sessionHealth(calls, EV)).toEqual({
      label: 'failing',
      score: 0,
      explanation:
        '7 requests (0 failed, 0 retried), 3 compactions, peak context 24%, 0/0 tool errors; model qwen3-8b',
    })
  })

  it('tells healthy, degraded and failing sessions apart', () => {
    const label = (...spans) => sessionHealth(spans, EV).label
    const opus = (tokens, more) => llm('x', 'claude-opus-5-6', tokens, more)
    const bad = opus(10, { success: false })
    const tools = (failed, all) =>
      Array.from({ length: all }, (_, i) => tool(`t${i}`, { success: i >= failed }))
    expect(label(opus(50_000))).toBe('healthy')
    expect(label(opus(700_000))).toBe('degraded')
    expect(label(opus(950_000))).toBe('failing')
    expect(label(bad)).toBe('degraded')
    expect(label(bad, bad, bad)).toBe('failing')
    expect(label(...tools(1, 4))).toBe('degraded')
    expect(label(...tools(1, 3))).toBe('healthy') // too few to say
    expect(label(...tools(1, 5))).toBe('healthy')
  })

  it('puts the same identifier on every verdict, so that a second run replaces it', () => {
    const spans = [llm('a', 'm', 1000), tool('b', { success: true }), llm('', 'm', 1000)]
    const onSpans = spanAnnotations(spans, EV)
    expect(onSpans.map((r) => `${r.span_id} ${r.name}`)).toEqual([
      'a llm_call',
      'a context_pressure',
      'a cache_reuse',
      'b tool_outcome',
    ])
    const onSessions = sessionAnnotations(spans, EV)
    expect(onSessions).toMatchObject([{ session_id: 's1', name: 'session_health' }])
    expect(onSessions[0].metadata.spans).toBe(3)
    for (const row of [...onSpans, ...onSessions]) {
      expect(row).toMatchObject({ identifier: 'observe-ai', annotator_kind: 'CODE' })
    }
  })
})

describe('the settings', () => {
  it('come from a flag, then the environment, then a default', () => {
    expect(settings([], {})).toMatchObject({
      project: 'default/claude-code',
      window: '24h',
      maxSpans: 5000,
      identifier: 'observe-ai',
      windows: { '*': 1_000_000 },
      high: 0.6,
      overflow: 0.9,
      thrash: 3,
    })
    const env = { EVALUATE_PROJECT: 'acme/claude-code', EVALUATE_MAX_SPANS: '10' }
    expect(settings(['--max-spans', '20'], env)).toMatchObject({
      project: 'acme/claude-code',
      maxSpans: 20,
    })
  })

  it('are refused when they make no sense', () => {
    for (const args of [
      ['--max-spans', '0'],
      ['--thrash-compactions', '1.5'],
      ['--pressure-high', 'x'],
      ['--pressure-high', '0.95'],
      ['--context-windows', '{"m": 0}'],
      ['--context-windows', '[1]'],
      ['--context-windows', 'm=1'],
      ['--window', '31d'],
      ['--window', '1w'],
      ['--window=-1h'],
      ['--since', '1h'],
    ]) {
      expect(() => settings(args, {}), args.join(' ')).toThrow()
    }
  })

  it('bound the time that is read', () => {
    const now = Date.parse('2026-01-10T00:00:00Z')
    expect(between('2d', now)).toEqual(['2026-01-08T00:00:00.000Z', '2026-01-10T00:00:00.000Z'])
  })
})

describe('against Phoenix', () => {
  let server
  afterEach(() => server?.close())
  /** Records every request, and answers the few reads. */
  async function serve({ spans = [], scales = [], handler } = {}) {
    const calls = []
    server = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const { pathname, searchParams } = new URL(req.url, 'http://x')
      calls.push({
        ask: `${req.method} ${decodeURIComponent(pathname)}`,
        query: Object.fromEntries(searchParams),
        body: body && JSON.parse(body),
        key: req.headers.authorization,
      })
      if (handler) return handler(req, res)
      let answer = {}
      if (pathname === '/v1/projects') {
        // Two pages, and names with a slash, which its routes do not take.
        const second = searchParams.get('cursor') === 'more'
        answer = second
          ? { data: [{ id: 'P2', name: 'acme/claude-code' }], next_cursor: null }
          : { data: [{ id: 'P1', name: 'default/claude-code' }], next_cursor: 'more' }
      } else if (pathname.endsWith('/spans')) {
        const at = Number(searchParams.get('cursor') ?? 0)
        const end = at + Number(searchParams.get('limit'))
        const next_cursor = end < spans.length ? String(end) : null
        answer = { data: spans.slice(at, end), next_cursor }
      } else if (pathname === '/v1/annotation_configs' && req.method === 'GET') {
        answer = { data: scales.map((name) => ({ name })), next_cursor: null }
      }
      res.end(JSON.stringify(answer))
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${server.address().port}`
    const posted = (path) => calls.filter((c) => c.ask === `POST ${path}`).map((c) => c.body)
    return { calls, posted, url, client: phoenix({ url, key: 'k' }) }
  }

  it('writes the verdicts, and leaves a scale that exists as it is', async () => {
    const { client, calls, posted } = await serve({
      spans: [llm('a', 'claude-opus-5-6', 1000)],
      scales: ['tool_outcome'],
    })
    const summary = await evaluate({ ...EV, project: 'acme/claude-code' }, client)
    expect(summary).toMatchObject({ spans: 1, span_annotations: 3, session_annotations: 1 })
    const onProject = calls.map((c) => c.ask).filter((ask) => ask.includes('/projects/'))
    expect(onProject[0]).toBe('GET /v1/projects/P2/spans')
    expect(onProject.at(-1)).toBe('PUT /v1/projects/P2/annotation_configs/session_health')
    expect(calls.every((c) => c.key === 'Bearer k')).toBe(true)

    const [onSpans] = posted('/v1/span_annotations')
    const [onSessions] = posted('/v1/session_annotations')
    expect(onSpans.data).toHaveLength(3)
    expect(onSessions.data[0]).toMatchObject({ session_id: 's1', result: { label: 'healthy' } })
    const made = posted('/v1/annotation_configs').map((c) => c.name)
    expect(made).toEqual(['llm_call', 'context_pressure', 'cache_reuse', 'session_health'])
    expect(summary.configs_created).toEqual(made)
    expect(render(summary)).toContain('context_pressure   ok 1')
  })

  it('writes nothing in a dry run', async () => {
    const { client, calls } = await serve({ spans: [llm('a', 'm', 1000)] })
    const summary = await evaluate({ ...EV, dryRun: true }, client)
    expect(summary).toMatchObject({ dry_run: true, span_annotations: 3 })
    expect(calls.filter((c) => !c.ask.startsWith('GET '))).toEqual([])
    expect(render(summary)).toContain('nothing written')
  })

  it('reads page after page, but not past its cap, and says when it stopped there', async () => {
    const spans = Array.from({ length: 2500 }, (_, i) => tool(`t${i}`, { success: true }))
    const { client, calls } = await serve({ spans })
    const all = await evaluate({ ...EV, dryRun: true }, client)
    expect(all).toMatchObject({ spans: 2500, capped: false })
    const reads = calls.filter((c) => c.ask === 'GET /v1/projects/P1/spans')
    expect(reads.map((c) => c.query.limit)).toEqual(['1000', '1000', '1000'])
    const some = await evaluate({ ...EV, dryRun: true, maxSpans: 1200 }, client)
    expect(some).toMatchObject({ spans: 1200, capped: true })
    expect(calls.filter((c) => c.ask === 'GET /v1/projects/P1/spans')).toHaveLength(3 + 2)
    expect(render(some)).toContain('raise --max-spans')
  })

  it('sends verdicts in batches', async () => {
    const spans = Array.from({ length: 1100 }, (_, i) => tool(`t${i}`, { success: true }))
    const { client, posted } = await serve({ spans })
    await evaluate(EV, client)
    expect(posted('/v1/span_annotations').map((b) => b.data.length)).toEqual([500, 500, 100])
  })

  it('sends a key only when there is one, and never after a redirect', async () => {
    const away = await serve({
      handler: (_req, res) => res.writeHead(302, { location: '/elsewhere' }).end(),
    })
    await expect(evaluate(EV, phoenix({ url: away.url, key: '' }))).rejects.toThrow()
    expect(away.calls.map((c) => c.key)).toEqual([undefined])
  })

  it('says what is wrong when it gets no spans', async () => {
    const refused = await serve({ handler: (_req, res) => res.writeHead(401).end('no key') })
    await expect(evaluate(EV, refused.client)).rejects.toThrow(
      'Phoenix answered 401 to GET /v1/projects: no key',
    )
    server.close()
    const other = await serve({ handler: (_req, res) => res.end('<!DOCTYPE html>') })
    await expect(evaluate(EV, other.client)).rejects.toThrow('is PHOENIX_URL right?')
    server.close()
    const { client } = await serve()
    await expect(evaluate({ ...EV, project: 'nope' }, client)).rejects.toThrow(
      'no project nope in Phoenix. It has: default/claude-code, acme/claude-code',
    )
  })
})
