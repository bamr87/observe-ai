// GET /api/telemetry/usage: what Claude Code reports about itself, for one tenant.
//
// Counters come from Prometheus and events from Elasticsearch. A part that cannot
// be read is {error}, and the rest of the document is still there. Cost is Claude
// Code's own list-price figure, so on a subscription it is not a bill.

import { BadQuery, COST_LABEL, iso, MAX_HITS, round } from './bounds'
import { clean } from './clean'
import { EVENT_FIELDS, ofTenant, searchLogs, SESSION_PREFIX } from './logs'
import { prometheus } from './metrics'
import { logStreams, tenantMatcher } from './scope'
import { StoreError, type StoreName } from './stores'

const WINDOWS = ['1h', '24h', '7d']

export interface UsageQuestion {
  window?: string
  session?: string
  limit: number
}

interface Failed {
  error: string
}
type Row = Record<string, string | number | null> & { value: number }

async function orError<T>(reading: Promise<T>): Promise<T | Failed> {
  try {
    return await reading
  } catch (err) {
    if (err instanceof StoreError || err instanceof BadQuery) return { error: err.message }
    throw err
  }
}

async function instant(query: string): Promise<any[]> {
  const answer = await prometheus('query', { query })
  return answer.data?.result ?? []
}

/** Every claude_code_* metric that holds something for this tenant. */
async function series(tenant: string): Promise<string[]> {
  const mine = `{__name__=~"claude_code_.*",${tenantMatcher(tenant)}}`
  const rows = await instant(`count by (__name__) (${mine})`)
  return rows.map((r) => String(r.metric.__name__)).sort()
}

/** How much a counter grew. `anchored` gives a session's exact figure. */
async function growth(
  tenant: string,
  window: string,
  name: string,
  labels: string[],
): Promise<Row[]> {
  const selector = `claude_code_${name}{${tenantMatcher(tenant)}}[${window}] anchored`
  const rows = await instant(`sum by (${labels.join(', ')}) (increase(${selector}))`)
  return rows
    .map((r): Row => ({
      ...Object.fromEntries(labels.map((l) => [l, r.metric[l] ?? null])),
      value: round(Number(r.value[1]), 4),
    }))
    .filter((r) => r.value !== 0)
    .sort((a, b) => b.value - a.value)
}

async function metrics(tenant: string, window: string) {
  const read = (name: string, ...labels: string[]) => orError(growth(tenant, window, name, labels))
  const [sessions, active, tokens, cost, lines, commits, pulls, decisions] = await Promise.all([
    read('session_count_total'),
    read('active_time_seconds_total', 'type'),
    read('token_usage_tokens_total', 'type', 'model'),
    read('cost_usage_USD_total', 'model'),
    read('lines_of_code_count_total', 'type'),
    read('commit_count_total'),
    read('pull_request_count_total'),
    read('code_edit_tool_decision_total', 'tool_name', 'decision'),
  ])
  const total = (rows: Row[] | Failed) =>
    Array.isArray(rows)
      ? round(
          rows.reduce((sum, r) => sum + r.value, 0),
          4,
        )
      : null
  return {
    window,
    sessions,
    active_time_s: active,
    tokens,
    cost: { label: COST_LABEL, by_model: cost },
    lines_of_code: lines,
    commits,
    pull_requests: pulls,
    tool_decisions: decisions,
    totals: {
      sessions: total(sessions),
      commits: total(commits),
      pull_requests: total(pulls),
      active_time_s: total(active),
      tokens: total(tokens),
      lines_of_code: total(lines),
      tool_decisions: total(decisions),
      cost_usd_api_equivalent: total(cost),
    },
  }
}

/** Events by kind, the latest requests and tool results, and a sum for each session. */
async function events(tenant: string, window: string, session: string | undefined, size: number) {
  const index = logStreams(tenant, ['claude'])
  const filter: object[] = [
    ofTenant(tenant),
    { range: { '@timestamp': { gte: `now-${window}` } } },
    ...(session ? [{ prefix: { 'claude.session_id': session } }] : []),
  ]
  const kinds = ['api_request', 'tool_result', 'api_error']
  const sum = (field: string) => ({ sum: { field: `claude.${field}` } })
  const [latest, counted] = await Promise.all([
    searchLogs(index, {
      size,
      sort: [{ '@timestamp': { order: 'desc', unmapped_type: 'date' } }],
      query: { bool: { filter: [...filter, { terms: { 'event.action': kinds } }] } },
      _source: [
        '@timestamp',
        'event.action',
        'claude.session_id',
        ...EVENT_FIELDS.map((f) => `claude.${f}`),
      ],
      aggs: {
        requests: {
          filter: { term: { 'event.action': 'api_request' } },
          aggs: {
            sessions: {
              terms: { field: 'claude.session_id', size: 15, order: { last: 'desc' } },
              aggs: {
                last: { max: { field: '@timestamp' } },
                cost: sum('cost_usd'),
                input: sum('input_tokens'),
                output: sum('output_tokens'),
                cache_read: sum('cache_read_tokens'),
                cache_creation: sum('cache_creation_tokens'),
                models: { terms: { field: 'claude.model', size: 5 } },
              },
            },
          },
        },
      },
    }),
    searchLogs(index, {
      size: 0,
      query: { bool: { filter } },
      aggs: { kinds: { terms: { field: 'event.action', size: 30 } } },
    }),
  ])
  const short = (id: unknown) => (typeof id === 'string' ? id.slice(0, 8) : null)
  const whole = (n: any) => Math.trunc(n?.value ?? 0)
  return {
    window,
    index,
    cost_label: COST_LABEL,
    counts: Object.fromEntries(
      (counted.aggregations?.kinds?.buckets ?? []).map((b: any) => [b.key, b.doc_count]),
    ),
    sessions: (latest.aggregations?.requests?.sessions?.buckets ?? []).map((b: any) => ({
      session: short(b.key),
      api_requests: b.doc_count,
      last: b.last?.value_as_string ?? null,
      cost_usd_api_equivalent: round(b.cost?.value ?? 0, 4),
      tokens: {
        input: whole(b.input),
        output: whole(b.output),
        cache_read: whole(b.cache_read),
        cache_creation: whole(b.cache_creation),
      },
      models: (b.models?.buckets ?? []).map((m: any) => m.key),
    })),
    recent: (latest.hits?.hits ?? []).map(({ _source: s = {} }: any) => ({
      ts: s['@timestamp'],
      event: s.event?.action,
      session: short(s.claude?.session_id),
      ...Object.fromEntries(
        EVENT_FIELDS.filter((f) => s.claude && Object.hasOwn(s.claude, f)).map((f) => [
          f,
          s.claude[f],
        ]),
      ),
    })),
  }
}

export async function queryUsage(tenant: string, asked: UsageQuestion) {
  const window = asked.window || '24h'
  if (!WINDOWS.includes(window)) throw new BadQuery(`window must be one of ${WINDOWS.join(', ')}`)
  if (asked.session && !SESSION_PREFIX.test(asked.session)) {
    throw new BadQuery('session must be a session id or its hex prefix')
  }
  const [names, counters, said] = await Promise.all([
    orError(series(tenant)),
    metrics(tenant, window),
    orError(events(tenant, window, asked.session, Math.min(asked.limit, MAX_HITS))),
  ])
  const state = (part: object) =>
    'error' in part ? { available: false, reason: part.error } : { available: true }
  const sources: Partial<Record<StoreName, { available: boolean }>> = {
    prometheus: state(names),
    elasticsearch: state(said),
  }
  return clean({
    available: Object.values(sources).some((s) => s.available),
    generated_at: iso(Date.now() / 1000),
    sources,
    cost_label: COST_LABEL,
    series: names,
    metrics: counters,
    events: said,
  })
}
