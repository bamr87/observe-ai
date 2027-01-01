#!/usr/bin/env node
// Judges the traces of coding agents in Phoenix, and writes each verdict back
// onto the span or session it is about, so that Phoenix can filter and sort by
// it. Plain rules, no model.
//
//   tool_outcome      a tool call succeeded or failed
//   llm_call          a request to a model was ok, needed a retry, or failed
//   context_pressure  the prompt's tokens over the model's context window
//   cache_reuse       the part of the prompt that came from the cache
//   session_health    healthy, degraded or failing: one verdict for a session
//
// Every verdict carries the same identifier, so a second run replaces the first
// one's instead of adding to them.
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { token } from './lib.mjs'

const TOOL_SPAN = 'claude_code.tool.execution'
const LLM_SPAN = 'claude_code.llm_request'
const PAGE = 1000
const BATCH = 500

const HELP = `node collectors/evaluate.mjs [options]

  --project NAME              the Phoenix project (EVALUATE_PROJECT, or default/claude-code)
  --window 24h|7d|…           how far back to read, at most 30d (EVALUATE_WINDOW, or 24h)
  --max-spans N               read no more than this, the newest first (EVALUATE_MAX_SPANS, or 5000)
  --identifier NAME           whose verdicts these are (EVALUATE_IDENTIFIER, or observe-ai)
  --context-windows JSON      tokens by model, "*" for the others
                              (EVALUATE_CONTEXT_WINDOWS, or {"*": 1000000})
  --pressure-high N           context_pressure is high from here (EVALUATE_PRESSURE_HIGH, or 0.6)
  --pressure-overflow N       and overflow from here (EVALUATE_PRESSURE_OVERFLOW, or 0.9)
  --thrash-compactions N      this many in a session is failing (EVALUATE_THRASH_COMPACTIONS, or 3)
  --dry-run                   read and judge, write nothing
  --json                      print the summary as JSON

Settings: PHOENIX_URL (http://127.0.0.1:4994), PHOENIX_API_KEY or PHOENIX_API_KEY_FILE.`

/** The scales, as Phoenix shows them. One that exists already is left as it is. */
const CONFIGS = [
  {
    name: 'tool_outcome',
    type: 'CATEGORICAL',
    optimization_direction: 'MAXIMIZE',
    description: `a tool call succeeded or failed (${TOOL_SPAN})`,
    values: [
      { label: 'ok', score: 1 },
      { label: 'error', score: 0 },
    ],
  },
  {
    name: 'llm_call',
    type: 'CATEGORICAL',
    optimization_direction: 'MAXIMIZE',
    description: `a request to a model was ok, needed a retry, or failed (${LLM_SPAN})`,
    values: [
      { label: 'ok', score: 1 },
      { label: 'retried', score: 0.5 },
      { label: 'failed', score: 0 },
    ],
  },
  {
    name: 'context_pressure',
    type: 'CONTINUOUS',
    optimization_direction: 'MINIMIZE',
    description:
      "prompt tokens (input, cache read and cache write) over the model's context window",
    lower_bound: 0,
    upper_bound: 1,
  },
  {
    name: 'cache_reuse',
    type: 'CONTINUOUS',
    optimization_direction: 'MAXIMIZE',
    description: 'the part of the prompt that came from the prompt cache',
    lower_bound: 0,
    upper_bound: 1,
  },
  {
    name: 'session_health',
    type: 'CATEGORICAL',
    optimization_direction: 'MAXIMIZE',
    description:
      "a session's tool errors, failed requests, compactions and highest context pressure, in one verdict",
    values: [
      { label: 'healthy', score: 1 },
      { label: 'degraded', score: 0.5 },
      { label: 'failing', score: 0 },
    ],
  },
]

// ── The verdicts ────────────────────────────────────────────────────────────

const attrs = (span) => span.attributes ?? {}
const truth = (v) => ({ true: true, false: false })[String(v).toLowerCase()] ?? null
const whole = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.trunc(n) : 0
}
const round = (n) => Number(n.toFixed(4))
const verdict = (label, score, explanation) => ({ label, score, explanation })

/** Claude Code's input_tokens leave the cache out, so the prompt is the sum of the three. */
export const promptTokens = (a) =>
  whole(a.input_tokens) + whole(a.cache_read_tokens) + whole(a.cache_creation_tokens)

export function toolOutcome(span) {
  if (span.name !== TOOL_SPAN) return null
  const a = attrs(span)
  const ok = truth(a.success)
  if (ok === null) return null
  if (ok) return verdict('ok', 1, `${a.tool_name || 'tool'} succeeded`)
  const why = a.error_class || a['error.type'] || a.error || 'no error class recorded'
  return verdict('error', 0, String(why).slice(0, 300))
}

export function llmCall(span) {
  if (span.name !== LLM_SPAN) return null
  const a = attrs(span)
  const attempt = whole(a.attempt) || 1
  const stop = a.stop_reason || '?'
  if (truth(a.success) === false) {
    return verdict('failed', 0, `the request failed (attempt ${attempt}, stop ${stop})`)
  }
  if (attempt > 1) return verdict('retried', 0.5, `succeeded on attempt ${attempt}`)
  return verdict('ok', 1, `one attempt, stop ${stop}`)
}

export function contextPressure(span, { windows, high, overflow }) {
  if (span.name !== LLM_SPAN) return null
  const a = attrs(span)
  const prompt = promptTokens(a)
  if (prompt <= 0) return null
  const window = (Object.hasOwn(windows, a.model) && windows[a.model]) || windows['*']
  const part = round(prompt / window)
  return verdict(
    part >= overflow ? 'overflow' : part >= high ? 'high' : 'ok',
    part,
    `${prompt} prompt tokens of ${a.model || 'the model'}'s ${window}-token window`,
  )
}

export function cacheReuse(span) {
  if (span.name !== LLM_SPAN) return null
  const a = attrs(span)
  const prompt = promptTokens(a)
  if (prompt <= 0) return null
  const read = whole(a.cache_read_tokens)
  const part = round(read / prompt)
  return verdict(
    part >= 0.5 ? 'high' : 'low',
    part,
    `${read} of ${prompt} prompt tokens read from the cache`,
  )
}

const ON_SPANS = {
  tool_outcome: toolOutcome,
  llm_call: llmCall,
  context_pressure: contextPressure,
  cache_reuse: cacheReuse,
}

/**
 * One verdict from a session's spans in the window. Failing: it compacted again
 * and again, a request was at overflow, or three requests failed. Degraded: a
 * request failed, pressure was high, or a quarter of four or more tool calls failed.
 */
export function sessionHealth(spans, ev) {
  const tools = spans.map(toolOutcome).filter(Boolean)
  const calls = spans.filter((s) => s.name === LLM_SPAN)
  const outcomes = calls.map((s) => llmCall(s).label)
  const failed = outcomes.filter((l) => l === 'failed').length
  const retried = outcomes.filter((l) => l === 'retried').length
  const compactions = calls.filter((s) => attrs(s).query_source_safe === 'compact').length
  const peak = calls.reduce((max, s) => Math.max(max, contextPressure(s, ev)?.score ?? 0), 0)
  const errors = tools.filter((t) => t.label === 'error').length
  const models = [...new Set(calls.map((s) => attrs(s).model).filter(Boolean))].sort()
  const facts =
    `${calls.length} requests (${failed} failed, ${retried} retried), ${compactions} compactions, ` +
    `peak context ${(peak * 100).toFixed(0)}%, ${errors}/${tools.length} tool errors; ` +
    `model ${models.join(', ') || '?'}`
  if (compactions >= ev.thrash || peak >= ev.overflow || failed >= 3) {
    return verdict('failing', 0, facts)
  }
  if (failed || peak >= ev.high || (tools.length >= 4 && errors / tools.length >= 0.25)) {
    return verdict('degraded', 0.5, facts)
  }
  return verdict('healthy', 1, facts)
}

const annotation = (ev, name, result, metadata = {}) => ({
  name,
  annotator_kind: 'CODE',
  result,
  identifier: ev.identifier,
  metadata: { evaluator: 'observe-ai', ...metadata },
})

export function spanAnnotations(spans, ev) {
  return spans.flatMap((span) => {
    const span_id = span.context?.span_id
    if (!span_id) return []
    return Object.entries(ON_SPANS).flatMap(([name, judge]) => {
      const result = judge(span, ev)
      return result ? [{ span_id, ...annotation(ev, name, result) }] : []
    })
  })
}

export function sessionAnnotations(spans, ev) {
  const sessions = new Map()
  for (const span of spans) {
    const id = attrs(span)['session.id']
    if (!id) continue
    if (!sessions.has(id)) sessions.set(id, [])
    sessions.get(id).push(span)
  }
  return [...sessions].map(([session_id, own]) => ({
    session_id,
    ...annotation(ev, 'session_health', sessionHealth(own, ev), { spans: own.length }),
  }))
}

// ── Phoenix ─────────────────────────────────────────────────────────────────

export function phoenix({ url, key, fetcher = fetch }) {
  async function request(method, path, { query = {}, body } = {}) {
    const target = new URL(path, url)
    for (const [k, v] of Object.entries(query)) if (v != null) target.searchParams.set(k, v)
    // The key goes to the server it was given for and nowhere else.
    const res = await fetcher(target, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    })
    const text = await res.text()
    if (!res.ok) {
      throw new Error(`Phoenix answered ${res.status} to ${method} ${path}: ${text.slice(0, 300)}`)
    }
    if (!text.trim()) return {}
    try {
      return JSON.parse(text)
    } catch {
      // It answers a path that it does not know with its own page.
      throw new Error(`Phoenix has no answer to ${method} ${path}: is PHOENIX_URL right?`)
    }
  }
  async function* pages(path, query) {
    for (let cursor = null; ;) {
      const page = await request('GET', path, { query: { ...query, cursor } })
      yield page.data ?? []
      cursor = page.next_cursor
      if (!cursor) return
    }
  }
  const project = (id) => `/v1/projects/${id}`

  return {
    /** A project's id. The routes take a name too, but not one with a slash in it. */
    async projectId(name) {
      const names = []
      for await (const page of pages('/v1/projects', { limit: 100 })) {
        const found = page.find((p) => p.name === name)
        if (found) return found.id
        names.push(...page.map((p) => p.name))
      }
      throw new Error(`no project ${name} in Phoenix. It has: ${names.join(', ')}`)
    },
    /** The newest `max` spans between two times. */
    async spans(id, [start_time, end_time], max) {
      const out = []
      const query = { start_time, end_time, limit: Math.min(PAGE, max) }
      for await (const page of pages(`${project(id)}/spans`, query)) {
        out.push(...page)
        if (out.length >= max) break
      }
      return out.slice(0, max)
    },
    /** Make the scales that are missing and show them all in the project. Returns the new ones. */
    async ensureConfigs(id) {
      const have = new Set()
      for await (const page of pages('/v1/annotation_configs', { limit: 100 })) {
        for (const c of page) have.add(c.name)
      }
      const made = CONFIGS.filter((c) => !have.has(c.name))
      for (const body of made) await request('POST', '/v1/annotation_configs', { body })
      for (const c of CONFIGS) await request('PUT', `${project(id)}/annotation_configs/${c.name}`)
      return made.map((c) => c.name)
    },
    /** `kind` is span or session. */
    async annotate(kind, rows) {
      for (let i = 0; i < rows.length; i += BATCH) {
        await request('POST', `/v1/${kind}_annotations`, {
          query: { sync: 'true' },
          body: { data: rows.slice(i, i + BATCH) },
        })
      }
    },
  }
}

// ── The command ─────────────────────────────────────────────────────────────

/** The times to read between, from `24h` or `7d`. */
export function between(window, now = Date.now()) {
  const m = /^(\d+)([hd])$/.exec(window)
  const hours = m ? Number(m[1]) * (m[2] === 'd' ? 24 : 1) : 0
  if (hours < 1 || hours > 30 * 24) throw new Error('--window is hours or days, 1h to 30d')
  return [now - hours * 3_600_000, now].map((t) => new Date(t).toISOString())
}

export function settings(argv, env = process.env) {
  const text = (name, standard) => ({
    type: 'string',
    default: env[`EVALUATE_${name}`] || standard,
  })
  const { values: v } = parseArgs({
    args: argv,
    options: {
      project: text('PROJECT', 'default/claude-code'),
      window: text('WINDOW', '24h'),
      'max-spans': text('MAX_SPANS', '5000'),
      identifier: text('IDENTIFIER', 'observe-ai'),
      'context-windows': text('CONTEXT_WINDOWS', '{}'),
      'pressure-high': text('PRESSURE_HIGH', '0.6'),
      'pressure-overflow': text('PRESSURE_OVERFLOW', '0.9'),
      'thrash-compactions': text('THRASH_COMPACTIONS', '3'),
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  })
  const number = (name, ok, what) => {
    const n = Number(v[name])
    if (!ok(n)) throw new Error(`--${name} is ${what}, not ${v[name]}`)
    return n
  }
  const count = (n) => Number.isInteger(n) && n > 0
  const part = (n) => n > 0
  let windows
  try {
    windows = JSON.parse(v['context-windows'])
  } catch {}
  if (!windows || Array.isArray(windows) || !Object.values(windows).every(count)) {
    throw new Error('--context-windows is JSON such as {"*": 200000, "qwen3-8b": 32768}')
  }
  const ev = {
    project: v.project,
    window: v.window,
    maxSpans: number('max-spans', count, 'a whole number above 0'),
    identifier: v.identifier,
    windows: { '*': 1_000_000, ...windows },
    high: number('pressure-high', part, 'a number above 0'),
    overflow: number('pressure-overflow', part, 'a number above 0'),
    thrash: number('thrash-compactions', count, 'a whole number above 0'),
    dryRun: v['dry-run'],
    json: v.json,
    help: v.help,
  }
  if (ev.high > ev.overflow) throw new Error('--pressure-high is above --pressure-overflow')
  between(ev.window)
  return ev
}

export async function evaluate(ev, server) {
  const times = between(ev.window)
  const project = await server.projectId(ev.project)
  const spans = await server.spans(project, times, ev.maxSpans)
  const onSpans = spanAnnotations(spans, ev)
  const onSessions = sessionAnnotations(spans, ev)
  const labels = {}
  for (const { name, result } of [...onSpans, ...onSessions]) {
    labels[name] ??= {}
    labels[name][result.label] = (labels[name][result.label] ?? 0) + 1
  }
  const summary = {
    project: ev.project,
    window: times,
    spans: spans.length,
    /** There may be more in the window than were read. */
    capped: spans.length === ev.maxSpans,
    span_annotations: onSpans.length,
    session_annotations: onSessions.length,
    labels,
    dry_run: ev.dryRun,
    configs_created: [],
  }
  if (ev.dryRun || !spans.length) return summary
  summary.configs_created = await server.ensureConfigs(project)
  await server.annotate('span', onSpans)
  await server.annotate('session', onSessions)
  return summary
}

export function render(s) {
  const [from, to] = s.window.map((t) => t.slice(0, 16))
  const lines = [
    `${s.spans} spans in ${s.project} (${from} to ${to})${s.dry_run ? ': a dry run, nothing written' : ''}`,
    `  ${s.span_annotations} verdicts on spans, ${s.session_annotations} on sessions`,
  ]
  if (s.capped) lines.push('  there may be more in this window: raise --max-spans to read them')
  for (const [name, labels] of Object.entries(s.labels)) {
    const counts = Object.entries(labels).map(([label, n]) => `${label} ${n}`)
    lines.push(`  ${name.padEnd(18)} ${counts.sort().join(', ')}`)
  }
  if (s.configs_created.length) lines.push(`  new scales: ${s.configs_created.join(', ')}`)
  return lines.join('\n')
}

async function main() {
  const ev = settings(process.argv.slice(2))
  if (ev.help) return console.log(HELP)
  const server = phoenix({
    url: process.env.PHOENIX_URL || 'http://127.0.0.1:4994',
    key:
      process.env.PHOENIX_API_KEY_FILE || process.env.PHOENIX_API_KEY
        ? token('PHOENIX_API_KEY')
        : '',
  })
  const summary = await evaluate(ev, server)
  console.log(ev.json ? JSON.stringify(summary, null, 2) : render(summary))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main().catch((err) => {
    console.error(
      `evaluate: ${err.cause?.code ? `${err.message} (${err.cause.code})` : err.message}`,
    )
    process.exitCode = 1
  })
}
