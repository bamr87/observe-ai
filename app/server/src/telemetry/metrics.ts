// GET /api/telemetry/metrics: a tenant's own PromQL over its claude_code_* metrics.

import {
  COST_LABEL,
  iso,
  MAX_POINTS,
  MAX_SERIES,
  seconds,
  TIMEOUT_S,
  timestamp,
  windowOf,
} from './bounds'
import { clean } from './clean'
import { IDENTITY_LABELS, scopeQuery } from './promql'
import { ask, StoreError } from './stores'

export interface MetricsQuestion {
  query?: string
  start?: string
  end?: string
  step?: string
}

/** One request to Prometheus. The query has to be scoped by the caller. */
export async function prometheus(path: string, params: Record<string, string | number>) {
  // Prometheus stops working when nobody waits any more.
  const all = { ...params, timeout: `${TIMEOUT_S}s` }
  const search = new URLSearchParams(Object.entries(all).map(([k, v]) => [k, String(v)]))
  const answer = await ask('prometheus', `/api/v1/${path}?${search}`)
  if (answer?.status !== 'success') throw new StoreError('prometheus gave no result')
  return answer
}

/** At `end`, or from `start` to `end` when there is a start. */
export async function queryMetrics(tenant: string, asked: MetricsQuestion) {
  const query = asked.query ?? ''
  const { metrics, scoped } = scopeQuery(query, tenant)
  let answer
  let shape
  if (asked.start) {
    const { start, end } = windowOf(asked.start, asked.end, '1h')
    const least = Math.max(Math.ceil((end - start) / MAX_POINTS), 1)
    const step = Math.max(asked.step ? seconds(asked.step) : 0, least)
    shape = { start: iso(start), end: iso(end), step_s: step }
    answer = await prometheus('query_range', { query: scoped, start, end, step })
  } else {
    const now = Date.now() / 1000
    const time = asked.end ? timestamp(asked.end, now) : now
    shape = { time: iso(time) }
    answer = await prometheus('query', { query: scoped, time })
  }

  const { resultType, result } = answer.data ?? {}
  const head = clean({ query, metrics, result_type: resultType, ...shape, cost_label: COST_LABEL })
  if (resultType === 'scalar') {
    return { ...head, value: result, series: [], series_total: 0, truncated: false }
  }
  if (!Array.isArray(result)) throw new StoreError('prometheus gave no result')
  // Samples are numbers, and there can be 100,000 of them, so only labels are cleaned.
  const series = result.slice(0, MAX_SERIES).map(({ metric, ...samples }) => ({
    metric: clean(
      Object.fromEntries(Object.entries(metric ?? {}).filter(([k]) => !IDENTITY_LABELS.has(k))),
    ),
    ...samples,
  }))
  return {
    ...head,
    series,
    series_total: result.length,
    truncated: result.length > MAX_SERIES,
    ...(answer.warnings ? { warnings: clean(answer.warnings) } : {}),
  }
}
