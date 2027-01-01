import { normalize } from './src/normalize.ts'
import { protect } from './src/protected.ts'
// One-off local history import. The running server continues to own live intake.
import { SqliteAdapter } from './src/storage/sqlite-adapter.ts'
import { validateEnvelope } from './src/parser.ts'
import { applyContentMode } from './src/platform/redact.ts'
import { computeEventSignature } from './src/utils/event-signature.ts'
import Database from 'better-sqlite3'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
const control = new Database('/data/control.db', { readonly: true })
const tenant = control.prepare('SELECT status, settings FROM tenants WHERE id=?').get('default')
if (
  tenant.status !== 'active' ||
  (JSON.parse(tenant.settings).content ?? 'redacted') !== 'redacted'
)
  throw Error('Unexpected tenant settings')
const file = '/data/tenants/default/observe.db'
if (!existsSync(file)) throw Error('Missing review store')
const source = new Database(file, { readonly: true })
const snapshot = '/data/before-import-' + Date.now() + '.db'
await source.backup(snapshot)
source.close()
const copy = new Database(snapshot, { readonly: true })
if (copy.pragma('integrity_check', { simple: true }) !== 'ok') throw Error('Backup failed')
copy.close()
const store = new SqliteAdapter(file)
// Replaying an old source with richer hints changes the envelope signature.
// Require the same native reference, time, hook and both identities as well.
const existingSource = store.db.prepare(`
  SELECT 1 FROM events WHERE session_id=? AND timestamp=? AND agent_id=? AND hook_name=?
    AND json_extract(payload,'$.source')=? AND json_extract(payload,'$.source_id')=? LIMIT 1
`)
const counts = {},
  projects = new Map(),
  sessions = new Set(),
  agents = new Set()
let batch = []
async function write() {
  store.db.exec('BEGIN IMMEDIATE')
  try {
    for (const input of batch) {
      const { envelope: raw, timestamp } = validateEnvelope(input)
      const signatureHash = computeEventSignature(raw, timestamp)
      if (await store.findEventBySignatureHash(signatureHash)) continue
      const { envelope: e } = applyContentMode(normalize(protect(raw)), 'redacted')
      const { sessionId, agentId, agentClass, hookName, payload, _meta } = e
      if (
        payload.source &&
        payload.source_id != null &&
        existingSource.get(
          sessionId,
          timestamp,
          agentId,
          hookName,
          payload.source,
          payload.source_id,
        )
      )
        continue
      {
        const slug = _meta.project.slug
        if (!projects.has(slug))
          projects.set(slug, (await store.findOrCreateProjectBySlug(slug)).id)
        const s = _meta.session ?? {}
        await store.upsertSession(
          sessionId,
          projects.get(slug),
          s.slug ?? null,
          s.metadata ?? null,
          timestamp,
          s.transcriptPath,
          s.startCwd ?? e.cwd,
        )
        sessions.add(sessionId)
      }
      {
        const a = _meta.agent ?? {}
        await store.upsertAgent(
          agentId,
          sessionId,
          null,
          a.name ?? agentClass,
          a.description ?? agentClass,
          a.type ?? agentClass,
          agentClass,
        )
        agents.add(agentId)
      }
      await store.insertEvent({
        sessionId,
        agentId,
        hookName,
        timestamp,
        payload,
        _meta,
        signatureHash,
        cwd: e.cwd ?? _meta.session?.startCwd,
      })
      if (e.flags?.stopsSession) await store.stopSession(sessionId, timestamp)
      if (e.flags?.clearsNotification) await store.clearSessionNotification(sessionId)
      if (e.flags?.startsNotification) await store.startSessionNotification(sessionId, timestamp)
      counts[agentClass] = (counts[agentClass] ?? 0) + 1
    }
    store.reconcileSessions()
    store.db.exec('COMMIT')
  } catch (err) {
    store.db.exec('ROLLBACK')
    throw err
  }
  batch = []
}
for await (const line of createInterface({ input: process.stdin })) {
  batch.push(JSON.parse(line))
  if (batch.length >= 250) await write()
}
await write()
store.close()
console.log({ counts, sessions: sessions.size })
