// app/server/src/routes/admin.ts
import { Hono } from 'hono'
import { readdirSync, statSync, unlinkSync } from 'fs'
import { basename, dirname, join } from 'path'
import type { SqliteAdapter } from '../storage/sqlite-adapter'
import { apiError } from '../errors'
import { config, hostPathOf } from '../config'
import type { Principal, Tenant } from '../platform/control-db'

type Env = {
  Variables: { store: SqliteAdapter; dbPath: string; principal: Principal; tenant: Tenant }
}

const KEEP_BACKUPS = 3

/** Bytes on disk. New writes sit in the write-ahead log until it is folded in. */
function sizeOnDisk(dbPath: string): number {
  return ['', '-wal'].reduce(
    (sum, suffix) => sum + (statSync(dbPath + suffix, { throwIfNoEntry: false })?.size ?? 0),
    0,
  )
}

const router = new Hono<Env>()

// GET /db/stats — DB file size + row counts for the Sessions tab
router.get('/db/stats', async (c) => {
  const store = c.get('store')
  const sizeBytes = sizeOnDisk(c.get('dbPath'))
  const { sessionCount, eventCount } = await store.getDbStats()
  // Where files live is the operator's business, not the tenant's.
  const dbPath = c.get('principal').role === 'operator' ? hostPathOf(c.get('dbPath')) : ''
  return c.json({ dbPath, sizeBytes, sessionCount, eventCount })
})

// POST /sessions/bulk-delete — delete multiple sessions and VACUUM
// Body: { sessionIds: string[] }
router.post('/sessions/bulk-delete', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { sessionIds?: unknown } | null
  const ids = body?.sessionIds
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
    return apiError(c, 400, 'sessionIds must be an array of strings')
  }
  const store = c.get('store')
  const sizeBefore = sizeOnDisk(c.get('dbPath'))

  console.log(`[admin] bulk-delete: starting for ${ids.length} session(s)`)
  const deleteStart = Date.now()
  const deleted = await store.deleteSessions(ids)
  console.log(
    `[admin] bulk-delete: removed ${deleted.events} events, ${deleted.agents} agents, ${deleted.sessions} sessions in ${Date.now() - deleteStart}ms`,
  )

  // VACUUM after delete so the file actually shrinks on disk. This is the
  // whole point of the Sessions tab; skipping it would leave users
  // confused about why "deleting 5GB of sessions" didn't free any space.
  const vacuumStart = Date.now()
  await store.vacuum()
  const sizeAfter = sizeOnDisk(c.get('dbPath'))
  const reclaimed = sizeBefore - sizeAfter
  console.log(
    `[admin] vacuum: ${sizeBefore} -> ${sizeAfter} bytes (reclaimed ${reclaimed}) in ${Date.now() - vacuumStart}ms`,
  )

  return c.json({ ok: true, deleted, sizeBefore, sizeAfter })
})

// DELETE /sessions/:id — delete session and all its data
router.delete('/sessions/:id', async (c) => {
  const store = c.get('store')
  const sessionId = c.req.param('id')
  const deleted = await store.deleteSession(sessionId)
  await store.vacuum()
  return c.json({ ok: true, deleted })
})

// DELETE /sessions/:id/events — clear events and agents for a specific session
router.delete('/sessions/:id/events', async (c) => {
  const store = c.get('store')
  const sessionId = c.req.param('id')
  const deleted = await store.clearSessionEvents(sessionId)
  await store.vacuum()
  return c.json({ ok: true, deleted })
})

// DELETE /projects/:id — delete a project and all its sessions, agents, events
router.delete('/projects/:id', async (c) => {
  const store = c.get('store')
  const projectId = Number(c.req.param('id'))
  if (isNaN(projectId)) return apiError(c, 400, 'Invalid project ID')
  const { sessionIds: _sessionIds, ...deleted } = await store.deleteProject(projectId)
  await store.vacuum()
  return c.json({ ok: true, deleted })
})

// DELETE /data — delete all data (projects, sessions, agents, events)
// Controlled by OBSERVE_AI_ALLOW_DB_RESET: allow | deny | backup (default)
router.delete('/data', async (c) => {
  const store = c.get('store')
  const policy = config.allowDbReset

  if (policy !== 'allow' && policy !== 'backup') {
    return apiError(c, 403, 'Database reset is disabled', {
      code: 'DB_RESET_DENIED',
      details: 'Set OBSERVE_AI_ALLOW_DB_RESET=allow or backup to enable',
    })
  }

  if (policy === 'backup') {
    const dbPath = c.get('dbPath')
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backupPath = dbPath.replace(/\.db$/, `-${timestamp}.bak.db`)
    try {
      // SQLite's own backup: copying the file alone leaves out the newest
      // writes, which are still in the write-ahead log.
      await store.backup(backupPath)
      // Backups do not count towards a tenant's storage, or a reset would free
      // nothing. A tenant with a limit keeps one, so it uses twice the limit at most.
      const keep = c.get('tenant').settings.maxDbBytes > 0 ? 1 : KEEP_BACKUPS
      const older = readdirSync(dirname(dbPath))
        .filter((f) => f.endsWith('.bak.db') && f !== basename(backupPath))
        .sort()
      for (const f of older.slice(0, Math.max(0, older.length - keep + 1))) {
        unlinkSync(join(dirname(dbPath), f))
      }
      console.log(`[admin] Database backed up to ${backupPath}`)
    } catch (err) {
      console.error('[admin] Failed to create database backup:', err)
      return apiError(c, 500, 'Failed to create database backup before reset', {
        code: 'BACKUP_FAILED',
      })
    }
  }

  const deleted = await store.clearAllData()
  await store.vacuum()
  return c.json({ ok: true, deleted })
})

export default router
