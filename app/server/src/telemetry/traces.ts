// GET /api/telemetry/traces: a tenant's own spans and traces in Phoenix.
//
// Phoenix has one project for each tenant and service, and every read here names
// one of this tenant's projects by its id. Trace and session ids are the caller's
// words: Phoenix looks for them inside that project and nowhere else.

import { BadQuery, iso, MAX_SPANS, pick, round, windowOf } from './bounds'
import { clean } from './clean'
import { projectPrefix } from './scope'
import { ask, StoreError } from './stores'

const TRACE_ID = /^[0-9a-f]{32}$/
const SESSION_ID = /^[0-9A-Za-z][0-9A-Za-z._:-]{3,127}$/
/** A tenant has one for each service that sends traces. The newest are read. */
const MAX_PROJECTS = 20
/** Phoenix's own limit for a page. Only counted, never returned. */
const COUNT_UP_TO = 1000

export interface TracesQuestion {
  session?: string
  trace_id?: string
  /** With a session: one row for each of its traces, not one for each span. */
  group?: string
  slowest: boolean
  since?: string
  limit: number
}

interface Project {
  id: string
  name: string
}

/** Phoenix finds the text anywhere in a name, so the start is compared here. */
async function projectsOf(tenant: string): Promise<Project[]> {
  const prefix = projectPrefix(tenant)
  const search = new URLSearchParams({ limit: '1000', name_contains: prefix })
  const { data = [] } = await ask('phoenix', `/v1/projects?${search}`)
  return data.filter((p: Project) => String(p.name).startsWith(prefix))
}

/** What each project answers, with the project's name on every row. */
async function fromEach(
  projects: Project[],
  what: 'spans' | 'traces',
  params: Record<string, string>,
): Promise<{ rows: any[]; more: boolean }> {
  const search = new URLSearchParams(params)
  const pages = await Promise.all(
    projects.map(async ({ id, name }) => {
      const path = `/v1/projects/${encodeURIComponent(id)}/${what}?${search}`
      const page = await ask('phoenix', path).catch((err) => {
        if (err instanceof StoreError && err.status === 404) return {} // deleted just now
        throw err
      })
      const rows = (page.data ?? []).map((row: object) => ({ ...row, project: name }))
      return { rows, more: !!page.next_cursor }
    }),
  )
  return { rows: pages.flatMap((p) => p.rows), more: pages.some((p) => p.more) }
}

/** Phoenix writes microseconds, and a Date holds milliseconds. */
function millis(at: unknown): number {
  const [, whole, part = '', zone = 'Z'] =
    /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d:\d\d)?$/.exec(String(at)) ?? []
  return Date.parse(`${whole}${zone}`) + Number(`0${part}`) * 1000
}
const latency = (row: any) => {
  const ms = millis(row.end_time) - millis(row.start_time)
  return Number.isNaN(ms) ? null : round(ms, 1)
}

const present = (row: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined && v !== null))

function spanRow(span: any) {
  const attr = (name: string) => pick(span.attributes, name)
  const tokens = present({
    prompt: attr('llm.token_count.prompt'),
    completion: attr('llm.token_count.completion'),
    total: attr('llm.token_count.total'),
    cache_read: attr('llm.token_count.prompt_details.cache_read'),
    cache_write: attr('llm.token_count.prompt_details.cache_write'),
  })
  return present({
    name: span.name,
    span_kind: span.span_kind,
    status: span.status_code,
    status_message: span.status_message || null,
    trace_id: span.context?.trace_id,
    span_id: span.context?.span_id,
    parent_id: span.parent_id,
    start_time: span.start_time,
    latency_ms: latency(span),
    model: attr('llm.model_name') ?? attr('model'),
    tokens: Object.keys(tokens).length ? tokens : null,
    tool: attr('tool.name'),
    session: attr('session.id'),
    project: span.project,
  })
}

const traceRow = (trace: any) => ({
  trace_id: trace.trace_id,
  start_time: trace.start_time,
  latency_ms: latency(trace),
  tokens: {
    prompt: trace.token_count_prompt,
    completion: trace.token_count_completion,
    total: trace.token_count_total,
  },
  project: trace.project,
})

const newest = (a: any, b: any) => millis(b.start_time) - millis(a.start_time)
const oldest = (a: any, b: any) => newest(b, a)
const slowest = (a: any, b: any) => (latency(b) ?? 0) - (latency(a) ?? 0)

export async function queryTraces(tenant: string, asked: TracesQuestion) {
  const limit = Math.min(asked.limit, MAX_SPANS)
  const { session, group } = asked
  const traceId = asked.trace_id?.toLowerCase()
  if (traceId && !TRACE_ID.test(traceId)) {
    throw new BadQuery('trace_id must be a 32-character hex OpenTelemetry trace id')
  }
  if (session && !SESSION_ID.test(session)) {
    throw new BadQuery('session must be a Claude Code session id')
  }
  if (group && (group !== 'trace' || !session || traceId)) {
    throw new BadQuery('group takes only the word trace, and only together with a session')
  }
  const { start, end } = windowOf(asked.since, undefined, '24h')

  const all = await projectsOf(tenant)
  const projects = all.slice(0, MAX_PROJECTS)
  const head = { projects: projects.map((p) => p.name), limit }
  /** The first rows of all projects together, in one order. */
  const answer = (
    kind: 'spans' | 'traces',
    { rows, more }: { rows: any[]; more: boolean },
    order: (a: any, b: any) => number,
  ) => {
    const shown = rows.sort(order).slice(0, limit)
    return {
      [kind]: shown.map(kind === 'spans' ? spanRow : traceRow),
      returned: shown.length,
      more: more || rows.length > shown.length || all.length > projects.length,
    }
  }

  if (traceId) {
    const found = await fromEach(projects, 'spans', {
      limit: String(limit),
      sort: 'start_time',
      order: 'asc',
      trace_id: traceId,
    })
    const rows = answer('spans', found, oldest)
    return clean({ ...head, mode: 'trace', trace_id: traceId, ...rows })
  }

  if (session && group) {
    // The whole session, however old: this is asked to link one to its traces.
    // Its id is the sender's and may be in use elsewhere, so Phoenix's row for it
    // only says which traces to look for, and each project still gives its own.
    const known = await ask('phoenix', `/v1/sessions/${encodeURIComponent(session)}`).catch(
      (err) => {
        if (err instanceof StoreError && err.status === 404) return null
        throw err
      },
    )
    const found = known
      ? await fromEach(projects, 'traces', {
          limit: String(COUNT_UP_TO),
          session_identifier: String(known.data?.id),
        })
      : { rows: [], more: false }
    const count = found.rows.length
    const rows = answer('traces', found, newest)
    return clean({ ...head, mode: 'session_traces', session, count, ...rows })
  }

  const window = { start_time: iso(start), end_time: iso(end) }
  const bounds = { since: window.start_time, until: window.end_time }
  if (session) {
    const found = await fromEach(projects, 'spans', {
      limit: String(limit),
      sort: 'start_time',
      order: 'desc',
      ...window,
      attribute: `session.id:${JSON.stringify(session)}`,
    })
    return clean({
      ...head,
      mode: 'session',
      session,
      ...bounds,
      ...answer('spans', found, newest),
    })
  }

  const found = await fromEach(projects, 'traces', {
    limit: String(limit),
    sort: asked.slowest ? 'latency_ms' : 'start_time',
    order: 'desc',
    ...window,
  })
  return clean({
    ...head,
    mode: asked.slowest ? 'slowest' : 'recent',
    ...bounds,
    ...answer('traces', found, asked.slowest ? slowest : newest),
  })
}
