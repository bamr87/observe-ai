// The questions a tenant may ask the stores behind the dashboard. Each answer is
// about the tenant that the gate chose; no parameter names another.
//
//   200 {available: true, …}         the answer
//   200 {available: false, reason}   the store is not there, or does not answer
//   422 {error}                      the question is outside the limits
//   429 {error}                      this tenant has enough questions open

import { Hono, type Context } from 'hono'
import { apiError } from '../errors'
import type { AppEnv } from '../platform/gate'
import { BadQuery, MAX_HITS, MAX_SPANS } from './bounds'
import { queryLogs } from './logs'
import { queryMetrics } from './metrics'
import { StoreError } from './stores'
import { queryTraces } from './traces'
import { queryUsage } from './usage'

/** Questions of one tenant that may wait for a store at the same time. */
export const MAX_OPEN_QUESTIONS = 4
const open = new Map<string, number>()

class Params {
  constructor(private c: Context) {}

  text(name: string, max = 200): string | undefined {
    const value = this.c.req.query(name)
    if (value !== undefined && value.length > max) {
      throw new BadQuery(`${name} is longer than ${max} characters`)
    }
    return value || undefined
  }
  limit(max: number, usual: number): number {
    const value = this.text('limit') ?? String(usual)
    if (!/^\d{1,4}$/.test(value) || Number(value) < 1 || Number(value) > max) {
      throw new BadQuery(`limit must be a number from 1 to ${max}`)
    }
    return Number(value)
  }
  flag(name: string): boolean {
    const value = this.text(name) ?? 'false'
    if (!['true', 'false', '1', '0'].includes(value)) throw new BadQuery(`${name} is true or false`)
    return value === 'true' || value === '1'
  }
}

const answer =
  (read: (tenant: string, q: Params) => Promise<object>) => async (c: Context<AppEnv>) => {
    const { id } = c.get('tenant')
    const waiting = open.get(id) ?? 0
    if (waiting >= MAX_OPEN_QUESTIONS) {
      c.header('Retry-After', '1')
      return apiError(c, 429, `At most ${MAX_OPEN_QUESTIONS} telemetry questions at a time`)
    }
    open.set(id, waiting + 1)
    try {
      return c.json({ available: true, ...(await read(id, new Params(c))) })
    } catch (err) {
      if (err instanceof BadQuery) return apiError(c, 422, err.message, { code: 'BAD_QUERY' })
      if (err instanceof StoreError) return c.json({ available: false, reason: err.message })
      throw err
    } finally {
      const left = open.get(id)! - 1
      if (left > 0) open.set(id, left)
      else open.delete(id)
    }
  }

const router = new Hono<AppEnv>()

router.get(
  '/telemetry/usage',
  answer((tenant, q) =>
    queryUsage(tenant, {
      window: q.text('window'),
      session: q.text('session'),
      limit: q.limit(MAX_HITS, 20),
    }),
  ),
)

router.get(
  '/telemetry/metrics',
  answer((tenant, q) =>
    queryMetrics(tenant, {
      query: q.text('query', 10_000), // scopeQuery says how long it may really be
      start: q.text('start'),
      end: q.text('end'),
      step: q.text('step'),
    }),
  ),
)

router.get(
  '/telemetry/logs',
  answer((tenant, q) =>
    queryLogs(tenant, {
      repo: q.text('repo', 201),
      run: q.text('run'),
      trace: q.text('trace'),
      session: q.text('session'),
      event: q.text('event'),
      level: q.text('level'),
      since: q.text('since'),
      until: q.text('until'),
      text: q.text('text', 1000),
      limit: q.limit(MAX_HITS, 20),
    }),
  ),
)

router.get(
  '/telemetry/traces',
  answer((tenant, q) =>
    queryTraces(tenant, {
      session: q.text('session'),
      trace_id: q.text('trace_id'),
      group: q.text('group'),
      slowest: q.flag('slowest'),
      since: q.text('since'),
      limit: q.limit(MAX_SPANS, 10),
    }),
  ),
)

export default router
