// Run from /app/server with --import tsx. stdin is the private facts.py pipe.
import Database from 'better-sqlite3'
import { SqliteAdapter } from './src/storage/sqlite-adapter.ts'
import { protect } from './src/protected.ts'
import { normalize } from './src/normalize.ts'
import { applyContentMode } from './src/platform/redact.ts'
import { json } from 'node:stream/consumers'

const facts = await json(process.stdin)
const control = new Database('/data/control.db', { readonly: true })
const tenant = control.prepare("SELECT status,settings FROM tenants WHERE id='default'").get()
if (
  tenant?.status !== 'active' ||
  (JSON.parse(tenant.settings).content ?? 'redacted') !== 'redacted'
)
  throw Error('Require active redacted tenant')
const file = '/data/tenants/default/observe.db'
const source = new Database(file, { readonly: true })
const snapshot = '/data/xe-repair-' + Date.now() + '.db'
await source.backup(snapshot)
source.close()
const copy = new Database(snapshot, { readonly: true })
if (copy.pragma('integrity_check', { simple: true }) !== 'ok') throw Error('Backup failed')
copy.close()
const store = new SqliteAdapter(file)
const db = store.db
const safe = (e) => applyContentMode(normalize(protect(e)), 'redacted').envelope
const find = db.prepare('SELECT id FROM projects WHERE slug=?')
const create = db.prepare('INSERT INTO projects(slug,name,created_at,updated_at) VALUES(?,?,?,?)')
const sessions = db.prepare(
  'UPDATE sessions SET start_cwd=?, transcript_path=?,metadata=?,project_id=?,work_context_id=?,parent_session_id=? WHERE id=?',
)
const agents = db.prepare('UPDATE agents SET name=?,agent_type=?,description=? WHERE id=?')
const events = db.prepare('UPDATE events SET payload=?,hook_name=? WHERE id=?')
const evidence = db.prepare(
  "SELECT json_extract(payload,'$.context.cwd') cwd FROM events WHERE session_id=? AND json_type(payload,'$.context.cwd')='text' ORDER BY timestamp LIMIT 1",
)
const commands = db.prepare(
  "SELECT payload FROM events WHERE session_id=? AND hook_name IN ('PreToolUse','PostToolUse') ORDER BY timestamp",
)
function workspace(id) {
  let fallback
  for (const { payload } of commands.iterate(id)) {
    const p = JSON.parse(payload)
    const path = p.input?.cwd ?? p.command_cwd
    if (typeof path === 'string' && path.startsWith('/')) return [path, 'first tool cwd']
    for (const text of [
      p.input?.command,
      p.input?.target_file,
      p.input?.relativeWorkspacePath,
      p.command_output,
    ]) {
      if (typeof text !== 'string') continue
      const root = text.match(/(?:^|[\s"'])(\/workspace|\/agent\/repo)(?:\/|\s|$)/)?.[1]
      if (root) fallback ??= root
    }
  }
  return [fallback, 'inferred from tool path']
}
const now = Date.now()
db.exec('BEGIN IMMEDIATE')
try {
  for (const s of db
    .prepare(
      'SELECT s.*,p.slug project,(SELECT a.agent_class FROM events e JOIN agents a ON e.agent_id=a.id WHERE e.session_id=s.id LIMIT 1) source FROM sessions s LEFT JOIN projects p ON p.id=s.project_id',
    )
    .all()) {
    const f = facts.sessions[s.id] ?? {}
    const info = JSON.parse(s.metadata ?? '{}')
    const cloud = s.source === 'grok-bot' && s.id.startsWith('bc-')
    const [inferred, origin] = cloud ? workspace(s.id) : []
    const cwd = s.start_cwd || f.cwd || evidence.get(s.id)?.cwd || inferred
    const path = s.transcript_path || f.path || (cloud ? 'grok://cloud/' + s.id : null)
    let slug = (f.project || s.project || 'local').toLowerCase()
    if (s.source === 'grok-bot') slug = 'grok-bot'
    else if (slug === 'grok-bot') slug = 'grok-bot-repo'
    if (['bash-365.com', 'bash-365-com'].includes(slug)) slug = 'bash-365'
    const parent = s.parent_session_id || (f.parent !== s.id ? f.parent : null)
    const hints = safe({
      payload: {},
      _meta: {
        session: {
          startCwd: cwd,
          transcriptPath: path,
          metadata: {
            ...info,
            source: s.source,
            cwd_origin:
              info.cwd_origin ?? (f.cwd ? 'source' : cwd ? (origin ?? 'event') : 'unavailable'),
            parent_session_id: parent,
            work_context_id: s.work_context_id ?? slug,
          },
        },
        project: { slug },
      },
    })._meta
    const m = hints.session
    const key = hints.project.slug
    const project = find.get(key)?.id ?? create.run(key, key, now, now).lastInsertRowid
    sessions.run(
      m.startCwd ?? null,
      m.transcriptPath ?? null,
      JSON.stringify(m.metadata),
      project,
      m.metadata.work_context_id,
      m.metadata.parent_session_id ?? null,
      s.id,
    )
  }
  for (const a of db.prepare('SELECT * FROM agents').all()) {
    const f = facts.agents[a.id] ?? {}
    const kind = a.agent_type || f.type || a.agent_class
    const name = a.name || f.name || kind
    const { agent } = safe({
      payload: {},
      _meta: {
        agent: {
          name,
          type: kind,
          description: a.description || f.description || a.agent_class + ' · ' + kind,
        },
      },
    })._meta
    agents.run(agent.name, agent.type, agent.description, a.id)
  }
  db.exec(
    "UPDATE events AS e SET cwd=coalesce(nullif(json_extract(payload,'$.context.cwd'),''),nullif(json_extract(payload,'$.command_cwd'),''),(SELECT start_cwd FROM sessions WHERE id=e.session_id)) WHERE cwd IS NULL",
  )
  const rows = db.prepare(
    "SELECT e.id,e.session_id,e.hook_name,e.payload,a.agent_class FROM events e JOIN agents a ON a.id=e.agent_id WHERE e.id>? AND (e.hook_name IN ('PostToolUseFailure','AgentUsage','CodexRequest') OR (a.agent_class='codex' AND e.hook_name='PostToolUse')) ORDER BY e.id LIMIT 250",
  )
  let after = 0,
    changed = 0
  while (true) {
    const batch = rows.all(after)
    if (!batch.length) break
    for (const row of batch) {
      after = row.id
      const p = JSON.parse(row.payload)
      if (
        row.hook_name === 'PostToolUse' &&
        (p.command_exit === 0 || (!p.command_exit && !p.command_output?.includes?.('"exit_code"')))
      )
        continue
      if (row.hook_name === 'PostToolUseFailure' && p.error && p.error !== 'Tool reported failure')
        continue
      if (
        (row.hook_name === 'CodexRequest' || row.hook_name === 'AgentUsage') &&
        p.usage?.schema_version === 1
      )
        continue
      if (
        row.hook_name === 'PostToolUseFailure' &&
        (!p.error || p.error === 'Tool reported failure')
      ) {
        const reason = facts.errors[row.session_id + ':' + p.source_id]
        if (reason) p.error = reason
      }
      if (row.agent_class === 'kilo' && p.usage && facts.usage[p.source_id])
        p.usage.cache = facts.usage[p.source_id]
      const fixed = safe({ payload: p, hookName: row.hook_name, agentClass: row.agent_class })
      if (row.hook_name === 'PostToolUse' && fixed.payload.command_exit == null) continue
      const body = JSON.stringify(fixed.payload)
      if (body !== row.payload) {
        events.run(body, fixed.hookName, row.id)
        changed++
      }
    }
  }
  // Only remove empty aliases. Other empty projects may have been created intentionally.
  db.exec(
    "DELETE FROM projects WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE project_id=projects.id) AND (slug IN ('bash-365-com','bash-365.com') OR (slug<>lower(slug) AND EXISTS(SELECT 1 FROM projects p WHERE p.slug=lower(projects.slug))))",
  )
  store.reconcileSessions(now)
  if (db.pragma('foreign_key_check').length) throw Error('Foreign keys failed')
  db.exec('COMMIT')
  console.log({ changed })
} catch (e) {
  db.exec('ROLLBACK')
  throw e
} finally {
  store.close()
}
