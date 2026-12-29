// Bring a database from Agents Observe (or another Observe AI) into a tenant.
//
// The source is opened read-only and copied with SQLite's backup, so the tool
// that owns it can keep running. Its rows then go into a database this server
// made, because the file may come from anywhere: a trigger or a view in it would
// otherwise run on every event the tenant records from then on. Last comes the
// tenant's content mode: the original stored everything as sent, secrets included.

import Database from 'better-sqlite3'
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { SqliteAdapter } from '../storage/sqlite-adapter'
import { applyContentMode, redactValue } from './redact'
import { ControlError } from './control-db'
import type { Platform } from './platform'
import type { EventEnvelope } from '../types'

export interface ImportResult {
  sessions: number
  events: number
  redactions: number
}

const TABLES = ['projects', 'sessions', 'agents', 'events', 'filters']

/** Copy the rows of `from` into `to`, a new database, and nothing but the rows. */
async function copyRows(from: string, to: string): Promise<void> {
  const theirs = new Database(from)
  theirs.pragma('trusted_schema = OFF')
  const code = theirs
    .prepare("SELECT type, name FROM sqlite_master WHERE type IN ('trigger','view')")
    .all() as { type: string; name: string }[]
  for (const { type, name } of code) theirs.exec(`DROP ${type} "${name.replaceAll('"', '""')}"`)
  theirs.close()
  new SqliteAdapter(from).close() // bring an older schema up to date

  new SqliteAdapter(to).close()
  const db = new Database(to)
  db.pragma('trusted_schema = OFF')
  db.pragma('foreign_keys = OFF') // the tables arrive one after the other
  db.prepare('ATTACH ? AS theirs').run(from)
  const columns = (schema: string, table: string) =>
    (db.pragma(`${schema}.table_info(${table})`) as { name: string }[]).map((c) => c.name)
  db.transaction(() => {
    for (const table of TABLES) {
      const has = new Set(columns('theirs', table))
      const both = columns('main', table)
        .filter((c) => has.has(c))
        .join(', ')
      db.exec(`DELETE FROM main.${table}`)
      db.exec(`INSERT INTO main.${table} (${both}) SELECT ${both} FROM theirs.${table}`)
    }
  })()
  db.close()

  // Here only: this server's own databases enforce their references.
  const store = new SqliteAdapter(to)
  await store.repairOrphans()
  store.close()
}

export async function importDatabase(
  platform: Platform,
  tenantId: string,
  source: string,
): Promise<ImportResult> {
  const tenant = platform.control.getTenant(tenantId)
  if (!tenant) throw new ControlError(`no tenant ${tenantId}`)
  if (!existsSync(source)) throw new ControlError(`no such file: ${source}`)
  if (platform.stores.exists(tenantId)) {
    const lease = platform.stores.acquire(tenantId)
    const { eventCount } = await lease.store.getDbStats()
    lease.release()
    if (eventCount > 0) {
      throw new ControlError(
        `tenant ${tenantId} already has ${eventCount} events; import into a new one`,
      )
    }
  }

  const target = platform.stores.dbPath(tenantId)
  const work = `${target}.importing`
  const incoming = `${target}.incoming`
  const remove = (path: string) => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true })
  }
  mkdirSync(platform.stores.dir(tenantId), { recursive: true, mode: 0o700 })
  remove(work)
  remove(incoming)

  try {
    const from = new Database(source, { readonly: true, fileMustExist: true })
    try {
      const tables = from
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('sessions','events','agents')",
        )
        .all()
      if (tables.length !== 3) throw new ControlError(`${source} is not an Agents Observe database`)
      await from.backup(incoming)
    } finally {
      from.close()
    }

    await copyRows(incoming, work)
    remove(incoming)

    const db = new Database(work)
    let redactions = 0
    const hit = () => void redactions++
    const mode = tenant.settings.content
    if (mode !== 'full') {
      const update = db.prepare('UPDATE events SET payload = ?, _meta = ? WHERE id = ?')
      const page = db.prepare(
        'SELECT id, payload, _meta FROM events WHERE id > ? ORDER BY id LIMIT 500',
      )
      let last = 0
      for (;;) {
        const rows = page.all(last) as { id: number; payload: string; _meta: string | null }[]
        if (rows.length === 0) break
        db.transaction(() => {
          for (const row of rows) {
            const done = applyContentMode(
              {
                payload: JSON.parse(row.payload),
                _meta: row._meta ? JSON.parse(row._meta) : undefined,
              } as EventEnvelope,
              mode,
            )
            redactions += done.redactions
            const { payload, _meta } = done.envelope
            update.run(JSON.stringify(payload), _meta ? JSON.stringify(_meta) : null, row.id)
          }
        })()
        last = rows[rows.length - 1].id
      }
      // Names people gave stay; text an agent wrote from a prompt follows the mode.
      const clean = (v: string | null) => (v === null ? null : (redactValue(v, hit) as string))
      const setAgent = db.prepare('UPDATE agents SET name = ?, description = ? WHERE id = ?')
      const setSession = db.prepare('UPDATE sessions SET slug = ?, metadata = ? WHERE id = ?')
      db.transaction(() => {
        for (const a of db.prepare('SELECT id, name, description FROM agents').all() as any[]) {
          setAgent.run(
            ...(mode === 'metadata' ? [null, null] : [clean(a.name), clean(a.description)]),
            a.id,
          )
        }
        for (const s of db.prepare('SELECT id, slug, metadata FROM sessions').all() as any[]) {
          setSession.run(clean(s.slug), clean(s.metadata), s.id)
        }
      })()
    }
    // VACUUM also drops the freed pages, which still hold the text just masked.
    db.exec('VACUUM')
    db.pragma('wal_checkpoint(TRUNCATE)')
    const count = (table: string) =>
      (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
    const result = { sessions: count('sessions'), events: count('events'), redactions }
    db.close()

    remove(target)
    renameSync(work, target)
    return result
  } finally {
    remove(work)
    remove(incoming)
  }
}
