// GET /api/insights/*: what the sessions of a tenant did, computed on the server.

import { Hono, type Context } from 'hono'
import { apiError } from '../errors'
import { MAX_ID_CHARS } from '../limits'
import type { Tenant } from '../platform/control-db'
import type { EventStore } from '../storage/types'
import * as insights from '../insights/queries'
import { answer, Busy } from '../insights/runner'
import { BadQuery } from '../insights/when'

type Env = { Variables: { store: EventStore; tenant: Tenant } }

/** One text parameter. What is too long is refused and not cut. */
function text(c: Context, name: string, max: number, standard = ''): string {
  const value = c.req.query(name) || standard
  if (value.length > max) throw new BadQuery(`${name} is limited to ${max} characters`)
  return value
}

function whole(c: Context, name: string, standard: number, min: number, max: number): number {
  const raw = c.req.query(name) || String(standard)
  const value = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN
  if (!(value >= min && value <= max)) {
    throw new BadQuery(`${name} must be a whole number from ${min} to ${max}`)
  }
  return value
}

function yes(c: Context, name: string): boolean {
  const raw = (c.req.query(name) || 'false').toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true
  if (['0', 'false', 'no', 'off'].includes(raw)) return false
  throw new BadQuery(`${name} must be true or false`)
}

const sessionId = (c: Context) => text(c, 'session', MAX_ID_CHARS)
const window = (c: Context) => text(c, 'window', 8, '24h')

const router = new Hono<Env>()

/** One route: `read` takes the query apart, `ask` answers it. */
function route<Q>(
  name: string,
  read: (c: Context) => Q,
  ask: (scope: insights.Scope, query: Q) => Promise<object>,
) {
  router.get(`/insights/${name}`, async (c) => {
    const store = c.get('store')
    const { settings } = c.get('tenant')
    try {
      const query = read(c)
      const question = JSON.stringify([name, query, settings])
      const doc = await answer(store, question, () =>
        ask({ store, settings, now: Date.now() }, query),
      )
      return c.json(doc)
    } catch (err) {
      if (err instanceof BadQuery) return apiError(c, 422, err.message, { code: err.code })
      if (err instanceof Busy) {
        c.header('Retry-After', '5')
        return apiError(c, 429, 'Too many analyses are waiting already', { code: 'BUSY' })
      }
      throw err
    }
  })
}

route(
  'activity',
  (c) => ({ seconds: whole(c, 'window_s', 86400, 1800, 7776000) }),
  insights.activity,
)
route('status', () => ({}), insights.status)
route(
  'sessions',
  (c) => ({
    window: window(c),
    project: text(c, 'project', 200),
    host: text(c, 'host', 100),
    agentClass: text(c, 'agent_class', MAX_ID_CHARS),
    state: text(c, 'state', 16),
    limit: whole(c, 'limit', 25, 1, insights.MAX_SESSIONS),
    timeline: yes(c, 'timeline'),
  }),
  insights.sessions,
)
route(
  'session',
  (c) => ({ session: sessionId(c), include: text(c, 'include', 100, 'summary') }),
  insights.session,
)
route(
  'events',
  (c) => ({
    session: sessionId(c),
    since: text(c, 'since', 40),
    hook: text(c, 'hook', MAX_ID_CHARS),
    search: text(c, 'search', 200),
    limit: whole(c, 'limit', 50, 1, insights.MAX_EVENTS),
    offset: whole(c, 'offset', 0, 0, 100_000),
  }),
  insights.events,
)
route('waiting', (c) => ({ window: window(c) }), insights.waiting)
route('flow', (c) => ({ window: window(c) }), insights.flow)
route(
  'summary',
  (c) => ({
    window: window(c),
    groupBy: text(c, 'group_by', 16, 'project'),
    timeline: yes(c, 'timeline'),
  }),
  insights.summary,
)

export default router
