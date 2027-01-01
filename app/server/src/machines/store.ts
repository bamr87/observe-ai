// A tenant's machines: the latest report of each, their alerts, and what people
// asked them to do. Lives in the tenant's own database, next to its events.

import type Database from 'better-sqlite3'
import type { Alert, Report, Severity, Snapshot } from './report'

/** A machine that is away does not find old requests when it comes back. */
export const REQUEST_TTL_MS = 5 * 60_000
/** Handed over, and no word since: the machine may have stopped in the middle. */
export const ANSWER_TTL_MS = 4 * 60_000
const KEEP_REQUESTS = 500

export type RequestState = 'waiting' | 'sent' | 'done' | 'failed' | 'expired' | 'unanswered'

export interface MachineRow {
  name: string
  tokenId: string
  firstSeen: number
  lastSeen: number
  snapshot: Snapshot
}

export interface MachineRequest {
  id: number
  machine: string
  verb: string
  target: string
  args: Record<string, unknown>
  by: string
  askedAt: number
  state: RequestState
  doneAt: number | null
  message: string
}

export interface AlertQuery {
  open?: boolean
  severity?: Severity[]
  /** Only alerts with a smaller id: the next page. */
  before?: number
  limit: number
}

const toRequest = (r: any): MachineRequest => ({
  id: r.id,
  machine: r.machine,
  verb: r.verb,
  target: r.target,
  args: JSON.parse(r.args),
  by: r.asked_by,
  askedAt: r.asked_at,
  state: r.state,
  doneAt: r.done_at,
  message: r.message,
})

const toAlert = (r: any): Alert => ({
  id: r.id,
  at: r.at,
  severity: r.severity,
  source: r.source,
  rule: r.rule,
  category: r.category,
  fp: r.fp,
  key: r.key,
  title: r.title,
  detail: JSON.parse(r.detail),
  acked: r.acked === 1,
})

export class MachineStore {
  constructor(private db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS machines (
        name TEXT PRIMARY KEY,
        token_id TEXT NOT NULL,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        snapshot TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS machine_alerts (
        machine TEXT NOT NULL REFERENCES machines(name) ON DELETE CASCADE,
        id INTEGER NOT NULL,
        at INTEGER NOT NULL,
        severity TEXT NOT NULL,
        source TEXT NOT NULL,
        rule TEXT NOT NULL,
        category TEXT NOT NULL,
        fp TEXT NOT NULL,
        key TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        acked INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (machine, id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_machine_alerts_open
        ON machine_alerts(machine, severity) WHERE acked = 0;
      CREATE TABLE IF NOT EXISTS machine_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        machine TEXT NOT NULL REFERENCES machines(name) ON DELETE CASCADE,
        verb TEXT NOT NULL,
        target TEXT NOT NULL,
        args TEXT NOT NULL,
        asked_by TEXT NOT NULL,
        asked_at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'waiting',
        sent_at INTEGER,
        done_at INTEGER,
        message TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_machine_requests ON machine_requests(machine, id);`)
  }

  // --- a report ----------------------------------------------------------------

  /** Store a report. The answer is what the machine should know or do next. */
  receive(report: Report, tokenId: string, now = Date.now()) {
    return this.db.transaction(() => {
      const { machine } = report
      this.db
        .prepare(
          `INSERT INTO machines (name, token_id, first_seen, last_seen, snapshot)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (name) DO UPDATE SET
             token_id = excluded.token_id, last_seen = excluded.last_seen,
             snapshot = excluded.snapshot`,
        )
        .run(machine, tokenId, now, now, JSON.stringify(report.snapshot))
      this.takeAlerts(report)
      for (const r of report.results) {
        this.db
          .prepare(
            `UPDATE machine_requests SET state = ?, done_at = ?, message = ?
             WHERE id = ? AND machine = ? AND state IN ('sent', 'unanswered')`,
          )
          .run(r.ok ? 'done' : 'failed', now, r.message, r.id, machine)
      }
      this.expire(now)
      const requests = this.db
        .prepare(
          `UPDATE machine_requests SET state = 'sent', sent_at = ?
           WHERE machine = ? AND state = 'waiting' RETURNING *`,
        )
        .all(now, machine)
        .map(toRequest)
        .sort((a, b) => a.id - b.id)
      return { alertsAfter: this.newestAlert(machine), requests }
    })()
  }

  private takeAlerts({ machine, alerts, unacked, unackedFrom, newestAlert }: Report): void {
    // The machine counts from 1 again: its database was replaced. The old alerts
    // would hide the new ones, which arrive under the same ids.
    if (newestAlert !== null && newestAlert < this.newestAlert(machine)) {
      this.db.prepare('DELETE FROM machine_alerts WHERE machine = ?').run(machine)
    }
    const put = this.db.prepare(
      `INSERT INTO machine_alerts
         (machine, id, at, severity, source, rule, category, fp, key, title, detail, acked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (machine, id) DO UPDATE SET
         severity = excluded.severity, title = excluded.title, detail = excluded.detail,
         acked = MAX(acked, excluded.acked)`,
    )
    for (const a of alerts ?? []) {
      put.run(
        machine,
        a.id,
        a.at,
        a.severity,
        a.source,
        a.rule,
        a.category,
        a.fp,
        a.key,
        a.title,
        JSON.stringify(a.detail),
        // "It is over" is news, not something to deal with.
        a.acked || a.severity === 'info' ? 1 : 0,
      )
    }
    if (unacked) {
      // Acknowledged on the machine itself.
      this.db
        .prepare(
          `UPDATE machine_alerts SET acked = 1
           WHERE machine = ? AND acked = 0 AND id >= ?
             AND id NOT IN (SELECT value FROM json_each(?))`,
        )
        .run(machine, unackedFrom, JSON.stringify(unacked))
    }
  }

  private newestAlert(machine: string): number {
    const row = this.db
      .prepare('SELECT MAX(id) AS id FROM machine_alerts WHERE machine = ?')
      .get(machine) as { id: number | null }
    return row.id ?? 0
  }

  // --- reading -----------------------------------------------------------------

  private toMachine = (r: any): MachineRow => ({
    name: r.name,
    tokenId: r.token_id,
    firstSeen: r.first_seen,
    lastSeen: r.last_seen,
    snapshot: JSON.parse(r.snapshot),
  })

  list(): MachineRow[] {
    return this.db.prepare('SELECT * FROM machines ORDER BY name').all().map(this.toMachine)
  }

  get(name: string): MachineRow | null {
    const row = this.db.prepare('SELECT * FROM machines WHERE name = ?').get(name)
    return row ? this.toMachine(row) : null
  }

  openAlerts(machine: string): Record<Severity, number> {
    const out = { info: 0, warn: 0, high: 0, critical: 0 }
    const rows = this.db
      .prepare(
        `SELECT severity, COUNT(*) AS n FROM machine_alerts
         WHERE machine = ? AND acked = 0 GROUP BY severity`,
      )
      .all(machine) as { severity: Severity; n: number }[]
    for (const r of rows) out[r.severity] = r.n
    return out
  }

  alerts(machine: string, { open, severity, before, limit }: AlertQuery): Alert[] {
    const where = ['machine = @machine']
    if (open) where.push('acked = 0')
    if (severity?.length) where.push('severity IN (SELECT value FROM json_each(@severity))')
    if (before) where.push('id < @before')
    return this.db
      .prepare(
        `SELECT * FROM machine_alerts WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT @limit`,
      )
      .all({ machine, severity: JSON.stringify(severity ?? []), before: before ?? 0, limit })
      .map(toAlert)
  }

  requests(machine: string, limit = 30, now = Date.now()): MachineRequest[] {
    this.expire(now)
    return this.db
      .prepare('SELECT * FROM machine_requests WHERE machine = ? ORDER BY id DESC LIMIT ?')
      .all(machine, limit)
      .map(toRequest)
  }

  // --- asking ------------------------------------------------------------------

  ask(
    input: {
      machine: string
      verb: string
      target: string
      args?: Record<string, unknown>
      by: string
    },
    now = Date.now(),
  ): MachineRequest {
    return this.db.transaction(() => {
      this.expire(now)
      const row = this.db
        .prepare(
          `INSERT INTO machine_requests (machine, verb, target, args, asked_by, asked_at)
           VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .get(
          input.machine,
          input.verb,
          input.target,
          JSON.stringify(input.args ?? {}),
          input.by,
          now,
        )
      this.db
        .prepare(
          `DELETE FROM machine_requests WHERE machine = ? AND id <= (
             SELECT id FROM machine_requests WHERE machine = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`,
        )
        .run(input.machine, input.machine, KEEP_REQUESTS)
      return toRequest(row)
    })()
  }

  /** Is the same thing already on its way? Two clicks are one restart. */
  pending(machine: string, verb: string, target: string, now = Date.now()): MachineRequest | null {
    this.expire(now)
    const row = this.db
      .prepare(
        `SELECT * FROM machine_requests
         WHERE machine = ? AND verb = ? AND target = ? AND state IN ('waiting', 'sent')`,
      )
      .get(machine, verb, target)
    return row ? toRequest(row) : null
  }

  private expire(now: number): void {
    this.db
      .prepare(
        `UPDATE machine_requests SET state = 'expired', done_at = @now,
           message = 'the machine did not ask for it in time'
         WHERE state = 'waiting' AND asked_at <= @before`,
      )
      .run({ now, before: now - REQUEST_TTL_MS })
    this.db
      .prepare(
        `UPDATE machine_requests SET state = 'unanswered', done_at = @now,
           message = 'the machine took it and has not said what became of it'
         WHERE state = 'sent' AND sent_at <= @before`,
      )
      .run({ now, before: now - ANSWER_TTL_MS })
  }

  /** The ids that were open until now. */
  acknowledge(machine: string, ids: number[]): number[] {
    return (
      this.db
        .prepare(
          `UPDATE machine_alerts SET acked = 1
           WHERE machine = ? AND acked = 0 AND id IN (SELECT value FROM json_each(?))
           RETURNING id`,
        )
        .all(machine, JSON.stringify(ids)) as { id: number }[]
    ).map((r) => r.id)
  }

  // --- forgetting --------------------------------------------------------------

  remove(name: string): boolean {
    return this.db.prepare('DELETE FROM machines WHERE name = ?').run(name).changes === 1
  }

  clear(): number {
    return this.db.prepare('DELETE FROM machines').run().changes
  }

  /** Alerts past the tenant's retention. Never the newest: its id is the cursor. */
  prune(cutoff: number): number {
    return this.db
      .prepare(
        `DELETE FROM machine_alerts WHERE at < ? AND id <
           (SELECT MAX(id) FROM machine_alerts n WHERE n.machine = machine_alerts.machine)`,
      )
      .run(cutoff).changes
  }
}
