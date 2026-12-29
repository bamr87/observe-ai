// app/server/src/routes/sessions.ts
import { Hono } from 'hono'
import type { EventCursor, EventStore } from '../storage/types'
import { config } from '../config'
import { apiError } from '../errors'
import { MAX_NAME_CHARS } from '../limits'

function deriveSessionStatus(stoppedAt: number | null | undefined): string {
  return stoppedAt ? 'ended' : 'active'
}

function parseAgentClasses(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return []
  return raw.split(',').filter(Boolean)
}

type Env = {
  Variables: {
    store: EventStore
    broadcastToSession: (sessionId: string, msg: object) => void
    broadcastToAll: (msg: object) => void
  }
}

const LOG_LEVEL = config.logLevel

const router = new Hono<Env>()

/** On an answer that is not the last page: pass it back as `?cursor=`. */
export const NEXT_CURSOR_HEADER = 'X-Next-Cursor'
const MAX_LISTED = 10_000

const writeCursor = ({ timestamp, id }: EventCursor) => `${timestamp}_${id}`
function readCursor(raw: string): EventCursor | null {
  const m = /^(-?\d+(?:\.\d+)?)_(\d+)$/.exec(raw)
  return m ? { timestamp: Number(m[1]), id: Number(m[2]) } : null
}

/** A whole number from the query, or undefined when it is missing or not one. */
function whole(raw: string | undefined): number | undefined {
  const n = raw ? parseInt(raw, 10) : NaN
  return Number.isFinite(n) ? n : undefined
}
const listed = (raw: string | undefined, standard: number) =>
  Math.min(Math.max(1, whole(raw) ?? standard), MAX_LISTED)

function rowToRecentSession(r: any) {
  return {
    id: r.id,
    projectId: r.project_id,
    projectName: r.project_name,
    projectSlug: r.project_slug,
    slug: r.slug,
    transcriptPath: r.transcript_path || null,
    startCwd: r.start_cwd || null,
    status: deriveSessionStatus(r.stopped_at),
    startedAt: r.started_at,
    stoppedAt: r.stopped_at,
    metadata: r.metadata ? JSON.parse(r.metadata) : null,
    agentCount: r.agent_count,
    eventCount: r.event_count,
    lastActivity: r.last_activity,
    agentClasses: parseAgentClasses(r.agent_classes),
  }
}

// GET /sessions/recent
router.get('/sessions/recent', async (c) => {
  const store = c.get('store')
  // Optional activity window: only sessions with last activity >= since (ms).
  const rows = await store.getRecentSessions(
    listed(c.req.query('limit'), 20),
    whole(c.req.query('since')),
  )
  return c.json(rows.map(rowToRecentSession))
})

// GET /sessions/unassigned — sessions with project_id IS NULL, used by
// the sidebar's "Unassigned" bucket. Avoids the previous client-side
// filter on /sessions/recent that pulled rows the sidebar would
// immediately throw away.
router.get('/sessions/unassigned', async (c) => {
  const store = c.get('store')
  const rows = await store.getUnassignedSessions(listed(c.req.query('limit'), 100))
  return c.json(rows.map(rowToRecentSession))
})

// GET /sessions/:id
router.get('/sessions/:id', async (c) => {
  const store = c.get('store')
  const sessionId = decodeURIComponent(c.req.param('id'))
  const row = await store.getSessionById(sessionId)
  if (!row) return apiError(c, 404, 'Session not found')
  return c.json({
    id: row.id,
    projectId: row.project_id,
    projectSlug: row.project_slug,
    projectName: row.project_name,
    slug: row.slug,
    status: deriveSessionStatus(row.stopped_at),
    startedAt: row.started_at,
    stoppedAt: row.stopped_at,
    transcriptPath: row.transcript_path || null,
    startCwd: row.start_cwd || null,
    metadata: row.metadata ? JSON.parse(row.metadata) : null,
    agentCount: row.agent_count,
    eventCount: row.event_count,
    lastActivity: row.last_activity,
    agentClasses: parseAgentClasses(row.agent_classes),
  })
})

// GET /sessions/:id/agents
router.get('/sessions/:id/agents', async (c) => {
  const store = c.get('store')
  const sessionId = decodeURIComponent(c.req.param('id'))
  const rows = await store.getAgentsForSession(sessionId)
  const agents = rows.map((r: any) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    agentType: r.agent_type || null,
    agentClass: r.agent_class || null,
  }))
  return c.json(agents)
})

// Allow-list of opt-in `fields=` values. Default response omits all of
// these; clients pass `?fields=sessionId,cwd,createdAt,_meta` to opt in.
const OPT_IN_FIELDS = new Set(['sessionId', 'cwd', 'createdAt', '_meta'])

// GET /sessions/:id/events — in time order, a page at a time. The body is a plain
// list; the X-Next-Cursor header is there while more may follow.
router.get('/sessions/:id/events', async (c) => {
  const store = c.get('store')
  const sessionId = decodeURIComponent(c.req.param('id'))
  const cursorParam = c.req.query('cursor')
  const search = c.req.query('search') || undefined
  const agentIdParam = c.req.query('agentId')
  const fieldsParam = c.req.query('fields')

  const requested = new Set(
    (fieldsParam ?? '')
      .split(',')
      .map((f) => f.trim())
      .filter((f) => OPT_IN_FIELDS.has(f)),
  )

  const after = cursorParam ? readCursor(cursorParam) : undefined
  if (after === null) return apiError(c, 400, 'cursor is not one this server gave')
  if (c.req.query('offset')) return apiError(c, 400, 'offset is gone; use cursor')
  if (search && search.length > MAX_NAME_CHARS) {
    return apiError(c, 400, `search is limited to ${MAX_NAME_CHARS} characters`)
  }

  const { rows, next } = await store.getEventsForSession(sessionId, {
    agentIds: agentIdParam ? agentIdParam.split(',') : undefined,
    hookName: c.req.query('hookName') || undefined,
    search,
    since: whole(c.req.query('since')),
    after,
    limit: whole(c.req.query('limit')),
  })
  if (next) c.header(NEXT_CURSOR_HEADER, writeCursor(next))

  interface EventRow {
    id: number
    agentId: string
    hookName: string
    timestamp: number
    payload: unknown
    [key: string]: unknown
  }

  const events: EventRow[] = rows.map((r) => {
    const base: EventRow = {
      id: r.id,
      agentId: r.agent_id,
      hookName: r.hook_name,
      timestamp: r.timestamp,
      payload: JSON.parse(r.payload),
    }
    if (requested.has('sessionId')) base.sessionId = r.session_id
    if (requested.has('cwd')) base.cwd = r.cwd ?? null
    if (requested.has('createdAt')) base.createdAt = r.created_at ?? r.timestamp
    if (requested.has('_meta')) base._meta = r._meta ? JSON.parse(r._meta) : null
    return base
  })

  return c.json(events)
})

// PATCH /sessions/:id — update session table fields (slug, projectId)
router.patch('/sessions/:id', async (c) => {
  const store = c.get('store')
  const broadcastToAll = c.get('broadcastToAll')

  try {
    const sessionId = decodeURIComponent(c.req.param('id'))
    const data = (await c.req.json()) as Record<string, unknown>

    if (typeof data.slug === 'string') {
      const slug = data.slug.trim().slice(0, MAX_NAME_CHARS)
      if (!slug) return apiError(c, 400, 'slug must not be empty')
      await store.updateSessionSlug(sessionId, slug)

      if (LOG_LEVEL === 'debug') {
        console.log(`[METADATA] Session ${sessionId.slice(0, 8)} slug: ${slug}`)
      }

      broadcastToAll({ type: 'session_update', data: { id: sessionId, slug } as any })
    }

    if (data.projectId && typeof data.projectId === 'number') {
      await store.updateSessionProject(sessionId, data.projectId)
      broadcastToAll({
        type: 'session_update',
        data: { id: sessionId, projectId: data.projectId },
      })
    }

    return c.json({ ok: true })
  } catch {
    return apiError(c, 400, 'Invalid request')
  }
})

// PATCH /sessions/:id/metadata — merge keys into session metadata JSON
router.patch('/sessions/:id/metadata', async (c) => {
  const store = c.get('store')

  try {
    const sessionId = decodeURIComponent(c.req.param('id'))
    const patch = (await c.req.json()) as Record<string, unknown>

    if (!patch || typeof patch !== 'object' || Object.keys(patch).length === 0) {
      return apiError(c, 400, 'Provide at least one key to patch')
    }

    const fits = await store.patchSessionMetadata(sessionId, patch)
    if (!fits) return apiError(c, 413, "This session's metadata would be too large")
    return c.json({ ok: true })
  } catch {
    return apiError(c, 400, 'Invalid request')
  }
})

export default router
