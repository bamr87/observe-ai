// GET /api/telemetry/logs: a tenant's own log lines, newest first.

import {
  BadQuery,
  COST_LABEL,
  iso,
  MAX_HITS,
  MAX_TEXT_CHARS,
  pick,
  TIMEOUT_S,
  windowOf,
} from './bounds'
import { clean } from './clean'
import { logStreams } from './scope'
import { ask } from './stores'

/** What Claude Code says about one of its requests or tools. */
export const EVENT_FIELDS = [
  'model',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_creation_tokens',
  'cost_usd',
  'duration_ms',
  'effort',
  'speed',
  'query_source',
  'app_entrypoint',
  'app_version',
  'tool_name',
  'success',
  'decision',
  'error',
  'status_code',
  'prompt_length',
]
/** All that a hit may carry back. Who the user is and what a tool was given stay in the store. */
export const LOG_FIELDS = [
  '@timestamp',
  'message',
  'log.level',
  'event.action',
  'event.dataset',
  'event.module',
  'observe.repo',
  'observe.project',
  'service.name',
  'trace.id',
  'span.id',
  'ci.run_id',
  'ci.run_attempt',
  'ci.workflow',
  'ci.job',
  'ci.step',
  'ci.conclusion',
  'llm.model',
  'llm.cost_usd',
  'llm.turns',
  'llm.session_id',
  'claude.session_id',
  ...EVENT_FIELDS.map((f) => `claude.${f}`),
]
const EXCLUDES = ['user.*', 'claude.user_*', 'claude.organization_*', 'claude.process_owner']
const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'critical']

export const SESSION_PREFIX = /^[0-9a-fA-F-]{4,64}$/

export interface LogsQuestion {
  repo?: string
  run?: string
  trace?: string
  session?: string
  event?: string
  level?: string
  since?: string
  until?: string
  text?: string
  limit: number
}

type Clause = Record<string, unknown>
const either = (...should: Clause[]): Clause => ({ bool: { should, minimum_should_match: 1 } })

/** The one filter that every search for a tenant carries, besides naming its streams. */
export const ofTenant = (tenant: string): Clause => ({ term: { 'observe.tenant': tenant } })

export function searchLogs(streams: string, body: object): Promise<any> {
  // A stream that does not exist yet is an empty one.
  return ask('elasticsearch', `/${streams}/_search?ignore_unavailable=true&allow_no_indices=true`, {
    timeout: `${TIMEOUT_S}s`,
    ...body,
  })
}

/** Each filter: what it may look like, and the clause it becomes. */
const FILTERS: Record<string, [rx: RegExp, wants: string, clause: (value: string) => Clause]> = {
  repo: [
    /^[A-Za-z0-9._-]{1,100}(?:\/[A-Za-z0-9._-]{1,100})?$/,
    'must be owner/name or a project name',
    (v) => either({ term: { 'observe.repo': v } }, { term: { 'observe.project': v } }),
  ],
  run: [
    /^\d{1,15}$/,
    'must be a GitHub Actions run id (digits)',
    (v) => ({ term: { 'ci.run_id': Number(v) } }),
  ],
  trace: [/^[0-9a-f]{16,64}$/, 'must be a hex trace id', (v) => ({ term: { 'trace.id': v } })],
  session: [
    SESSION_PREFIX,
    'must be a session id or its hex prefix',
    (v) => either({ prefix: { 'claude.session_id': v } }, { prefix: { 'llm.session_id': v } }),
  ],
  event: [
    /^[a-z0-9_.]{1,64}$/,
    'must be an event.action such as api_request or tool_result',
    (v) => ({ term: { 'event.action': v } }),
  ],
  level: [
    new RegExp(`^(?:${LEVELS.join('|')})$`),
    `must be one of ${LEVELS.join(', ')}`,
    (v) => ({ term: { 'log.level': v } }),
  ],
}

export async function queryLogs(tenant: string, asked: LogsQuestion) {
  const { start, end } = windowOf(asked.since, asked.until, '24h')
  const range = { gte: Math.floor(start * 1000), lt: Math.floor(end * 1000) }
  const filter: Clause[] = [
    ofTenant(tenant),
    { range: { '@timestamp': { ...range, format: 'epoch_millis' } } },
  ]
  const filters: Record<string, string | number> = {}
  for (const [name, [rx, wants, clause]] of Object.entries(FILTERS)) {
    const raw = asked[name as keyof LogsQuestion]
    if (typeof raw !== 'string' || raw === '') continue
    const value = name === 'trace' || name === 'level' ? raw.toLowerCase() : raw
    if (!rx.test(value)) throw new BadQuery(`${name} ${wants}`)
    filter.push(clause(value))
    filters[name] = name === 'run' ? Number(value) : value
  }
  const must: Clause[] = []
  if (asked.text) {
    if (asked.text.length > MAX_TEXT_CHARS) {
      throw new BadQuery(`text is longer than ${MAX_TEXT_CHARS} characters`)
    }
    must.push({
      simple_query_string: {
        query: asked.text,
        fields: ['message'],
        default_operator: 'and',
        lenient: true,
        flags: 'AND|OR|NOT|PHRASE|PREFIX|PRECEDENCE|WHITESPACE|ESCAPE',
      },
    })
    filters.text = asked.text
  }

  const size = Math.min(asked.limit, MAX_HITS)
  const index = logStreams(tenant)
  const answer = await searchLogs(index, {
    size,
    track_total_hits: 10_000,
    sort: [{ '@timestamp': { order: 'desc', unmapped_type: 'date' } }],
    query: { bool: { filter, ...(must.length ? { must } : {}) } },
    _source: { includes: LOG_FIELDS, excludes: EXCLUDES },
  })
  const hits = (answer.hits?.hits ?? []).slice(0, size).map((hit: any) => {
    const row: Record<string, unknown> = { index: hit._index }
    for (const field of LOG_FIELDS) {
      const value = pick(hit._source, field)
      if (value !== undefined && value !== null) row[field] = value
    }
    return row
  })
  const total = answer.hits?.total?.value ?? hits.length
  return clean({
    index,
    filters,
    since: iso(start),
    until: iso(end),
    limit: size,
    returned: hits.length,
    total,
    total_relation: answer.hits?.total?.relation ?? 'eq',
    truncated: total > hits.length,
    cost_label: COST_LABEL,
    hits,
  })
}
