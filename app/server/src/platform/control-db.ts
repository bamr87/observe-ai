// The control database: tenants, API tokens, browser sessions and the audit log.
//
// It never holds agent data. Each tenant's events live in a database of their
// own (tenant-stores.ts), so no query here or there can join across tenants.

import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { generateToken, hashSecret, parseToken, proofOf, randomId, secretMatches } from './tokens'
import { PLATFORM_ROLES, type Role } from './permissions'
import { DEFAULT_SETTINGS, type TenantSettings } from './settings'

export interface Tenant {
  id: string
  name: string
  status: 'active' | 'suspended'
  settings: TenantSettings
  createdAt: number
}

export interface TokenInfo {
  id: string
  /** Null only for operator and monitor tokens. */
  tenantId: string | null
  name: string
  role: Role
  createdAt: number
  expiresAt: number | null
  lastUsedAt: number | null
  revokedAt: number | null
}

/** Who is calling, once a credential has been checked. */
export interface Principal {
  tokenId: string
  name: string
  role: Role
  tenantId: string | null
}

export interface AuditEntry {
  id: number
  at: number
  actor: string
  role: string
  tenantId: string | null
  action: string
  target: string | null
  ip: string | null
}

export class ControlError extends Error {}

/** Also the tenant's directory name, so nothing here may reach outside it. */
export const TENANT_ID_RX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const LAST_USED_EVERY_MS = 60_000
const AUDIT_MAX_AGE_MS = 400 * 86_400_000
/** For each tenant. At the most a tenant may write, this is over two days. */
const AUDIT_MAX_ROWS = 1_000_000

export class ControlDb {
  private db: Database.Database

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new Database(path)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = FULL')
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('busy_timeout = 5000')
    this.migrate()
  }

  private migrate(): void {
    const steps = [
      `CREATE TABLE tenants (
         id TEXT PRIMARY KEY,
         name TEXT NOT NULL,
         status TEXT NOT NULL CHECK (status IN ('active','suspended')) DEFAULT 'active',
         settings TEXT NOT NULL DEFAULT '{}',
         created_at INTEGER NOT NULL
       );
       CREATE TABLE tokens (
         id TEXT PRIMARY KEY,
         tenant_id TEXT REFERENCES tenants(id) ON DELETE CASCADE,
         name TEXT NOT NULL,
         role TEXT NOT NULL CHECK (role IN ('operator','monitor','admin','member','viewer','ingest')),
         secret_hash TEXT NOT NULL,
         created_at INTEGER NOT NULL,
         expires_at INTEGER,
         last_used_at INTEGER,
         revoked_at INTEGER,
         CHECK ((role IN ('operator','monitor')) = (tenant_id IS NULL))
       );
       CREATE INDEX idx_tokens_tenant ON tokens(tenant_id);
       CREATE TABLE web_sessions (
         id_hash TEXT PRIMARY KEY,
         token_id TEXT NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
         created_at INTEGER NOT NULL,
         expires_at INTEGER NOT NULL
       );
       CREATE TABLE audit_log (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         at INTEGER NOT NULL,
         actor TEXT NOT NULL,
         role TEXT NOT NULL,
         tenant_id TEXT,
         action TEXT NOT NULL,
         target TEXT,
         ip TEXT
       );
       CREATE INDEX idx_audit_tenant ON audit_log(tenant_id, id);`,
      // The role `machine`. SQLite cannot change a CHECK, so the table is rebuilt.
      `CREATE TABLE tokens_new (
         id TEXT PRIMARY KEY,
         tenant_id TEXT REFERENCES tenants(id) ON DELETE CASCADE,
         name TEXT NOT NULL,
         role TEXT NOT NULL
           CHECK (role IN ('operator','monitor','admin','member','viewer','ingest','machine')),
         secret_hash TEXT NOT NULL,
         created_at INTEGER NOT NULL,
         expires_at INTEGER,
         last_used_at INTEGER,
         revoked_at INTEGER,
         CHECK ((role IN ('operator','monitor')) = (tenant_id IS NULL))
       );
       INSERT INTO tokens_new
         SELECT id, tenant_id, name, role, secret_hash, created_at, expires_at, last_used_at, revoked_at
         FROM tokens;
       DROP TABLE tokens;
       ALTER TABLE tokens_new RENAME TO tokens;
       CREATE INDEX idx_tokens_tenant ON tokens(tenant_id);`,
    ]
    const at = this.db.pragma('user_version', { simple: true }) as number
    if (at >= steps.length) return
    // Else dropping a table that is being rebuilt deletes the rows that point to
    // it: every browser would be signed out.
    this.db.pragma('foreign_keys = OFF')
    for (let v = at; v < steps.length; v++) {
      this.db.transaction(() => {
        this.db.exec(steps[v])
        this.db.pragma(`user_version = ${v + 1}`)
      })()
    }
    this.db.pragma('foreign_keys = ON')
  }

  // --- tenants ---------------------------------------------------------------

  private toTenant(row: any): Tenant {
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      settings: { ...DEFAULT_SETTINGS, ...JSON.parse(row.settings) },
      createdAt: row.created_at,
    }
  }

  /**
   * `before` runs when the id is known to be free and nobody else can take it:
   * the place to move an earlier tenant's files out of the way.
   */
  createTenant(
    input: { id: string; name?: string; settings?: Partial<TenantSettings> },
    before = () => {},
  ): Tenant {
    if (!TENANT_ID_RX.test(input.id)) {
      throw new ControlError('a tenant id is 1 to 63 lowercase letters, digits and inner hyphens')
    }
    const name = (input.name ?? input.id).trim().slice(0, 120) || input.id
    return this.db
      .transaction(() => {
        if (this.getTenant(input.id)) throw new ControlError(`tenant ${input.id} already exists`)
        this.checkTranscripts(input.id, input.settings)
        before()
        // Later than anything an earlier tenant with this id did: see listAudit().
        const { last } = this.db
          .prepare('SELECT COALESCE(MAX(at), 0) AS last FROM audit_log WHERE tenant_id = ?')
          .get(input.id) as { last: number }
        this.db
          .prepare('INSERT INTO tenants (id, name, settings, created_at) VALUES (?, ?, ?, ?)')
          .run(input.id, name, JSON.stringify(input.settings ?? {}), Math.max(Date.now(), last + 1))
        return this.getTenant(input.id)!
      })
      .immediate()
  }

  /**
   * The server has one set of transcript directories, and a path in an event is
   * only the sender's word. Two tenants that read them could read each other's.
   */
  private checkTranscripts(id: string, settings?: Partial<TenantSettings>): void {
    if (!settings?.transcripts) return
    const other = this.listTenants().find((t) => t.id !== id && t.settings.transcripts)
    if (other) {
      throw new ControlError(
        `transcripts is on for tenant ${other.id}, and only one tenant can have it`,
      )
    }
  }

  getTenant(id: string): Tenant | null {
    const row = this.db.prepare('SELECT * FROM tenants WHERE id = ?').get(id)
    return row ? this.toTenant(row) : null
  }

  listTenants(): Tenant[] {
    return this.db
      .prepare('SELECT * FROM tenants ORDER BY id')
      .all()
      .map((r) => this.toTenant(r))
  }

  updateTenant(
    id: string,
    patch: { name?: string; status?: Tenant['status']; settings?: Partial<TenantSettings> },
  ): Tenant {
    return this.db
      .transaction(() => {
        const row = this.db.prepare('SELECT * FROM tenants WHERE id = ?').get(id) as any
        if (!row) throw new ControlError(`no tenant ${id}`)
        this.checkTranscripts(id, patch.settings)
        this.db
          .prepare('UPDATE tenants SET name = ?, status = ?, settings = ? WHERE id = ?')
          .run(
            patch.name?.trim().slice(0, 120) || row.name,
            patch.status ?? row.status,
            JSON.stringify({ ...JSON.parse(row.settings), ...patch.settings }),
            id,
          )
        return this.getTenant(id)!
      })
      .immediate()
  }

  /**
   * Removes the tenant, its tokens and its browser sessions. Its audit rows stay.
   * `moveData` runs in the same step: when it fails, the tenant is still there.
   */
  deleteTenant<T>(id: string, moveData: () => T): T {
    return this.db
      .transaction(() => {
        const done = this.db.prepare('DELETE FROM tenants WHERE id = ?').run(id)
        if (done.changes === 0) throw new ControlError(`no tenant ${id}`)
        return moveData()
      })
      .immediate()
  }

  // --- tokens ----------------------------------------------------------------

  private toToken(row: any): TokenInfo {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      name: row.name,
      role: row.role,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastUsedAt: row.last_used_at,
      revokedAt: row.revoked_at,
    }
  }

  /** The full token is returned once, here, and only its hash is kept. */
  createToken(input: {
    tenantId: string | null
    role: Role
    name: string
    expiresAt?: number | null
  }): { token: string; info: TokenInfo } {
    const { id, secret, token } = generateToken()
    return { token, info: this.insertToken(id, secret, input) }
  }

  /**
   * Install a token whose value was chosen elsewhere: the one a local install
   * writes to its own data directory, or one an operator passes in the
   * environment. Does nothing when that token already exists, revoked or not.
   */
  ensureToken(
    raw: string,
    input: { tenantId: string | null; role: Role; name: string },
  ): TokenInfo {
    const parts = parseToken(raw)
    if (!parts) throw new ControlError('a bootstrap token must look like oai_<12>_<43>')
    const row = this.db.prepare('SELECT * FROM tokens WHERE id = ?').get(parts.id) as any
    if (!row) return this.insertToken(parts.id, parts.secret, input)
    if (!secretMatches(parts.secret, row.secret_hash)) {
      throw new ControlError(`token id ${parts.id} already exists with another secret`)
    }
    return this.toToken(row)
  }

  private insertToken(
    id: string,
    secret: string,
    input: { tenantId: string | null; role: Role; name: string; expiresAt?: number | null },
  ): TokenInfo {
    if (PLATFORM_ROLES.includes(input.role) !== (input.tenantId === null)) {
      throw new ControlError(
        'operator and monitor tokens have no tenant; every other role needs one',
      )
    }
    if (input.tenantId !== null && !this.getTenant(input.tenantId)) {
      throw new ControlError(`no tenant ${input.tenantId}`)
    }
    const name = input.name.trim().slice(0, 120)
    if (!name) throw new ControlError('a token needs a name')
    this.db
      .prepare(
        `INSERT INTO tokens (id, tenant_id, name, role, secret_hash, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.tenantId,
        name,
        input.role,
        hashSecret(secret),
        Date.now(),
        input.expiresAt ?? null,
      )
    return this.toToken(this.db.prepare('SELECT * FROM tokens WHERE id = ?').get(id))
  }

  listTokens(tenantId: string | null): TokenInfo[] {
    return this.db
      .prepare('SELECT * FROM tokens WHERE tenant_id IS ? ORDER BY created_at DESC, id')
      .all(tenantId)
      .map((r) => this.toToken(r))
  }

  /** Scoped by tenant, so one tenant's admin cannot revoke another's token. */
  revokeToken(id: string, tenantId: string | null): boolean {
    return this.db.transaction(() => {
      const done = this.db
        .prepare(
          'UPDATE tokens SET revoked_at = ? WHERE id = ? AND tenant_id IS ? AND revoked_at IS NULL',
        )
        .run(Date.now(), id, tenantId)
      if (done.changes) this.db.prepare('DELETE FROM web_sessions WHERE token_id = ?').run(id)
      return done.changes === 1
    })()
  }

  countOperators(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM tokens WHERE role = 'operator' AND revoked_at IS NULL")
      .get() as { n: number }
    return row.n
  }

  // --- authentication --------------------------------------------------------

  private live(row: any): Principal | null {
    if (!row || row.revoked_at !== null) return null
    if (row.expires_at !== null && row.expires_at <= Date.now()) return null
    return { tokenId: row.id, name: row.name, role: row.role, tenantId: row.tenant_id }
  }

  authenticateToken(raw: string | null | undefined): Principal | null {
    const parts = parseToken(raw)
    if (!parts) return null
    const row = this.db.prepare('SELECT * FROM tokens WHERE id = ?').get(parts.id) as any
    if (!row || !secretMatches(parts.secret, row.secret_hash)) return null
    const principal = this.live(row)
    if (principal && Date.now() - (row.last_used_at ?? 0) > LAST_USED_EVERY_MS) {
      this.db.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?').run(Date.now(), row.id)
    }
    return principal
  }

  /**
   * Shows that this server knows a token, without saying it: the caller sends the
   * token's id and a number used once, and can check the answer with the secret.
   */
  proveToken(id: string, nonce: string): string | null {
    const row = this.db.prepare('SELECT secret_hash FROM tokens WHERE id = ?').get(id) as
      { secret_hash: string } | undefined
    return row ? proofOf(row.secret_hash, nonce) : null
  }

  createWebSession(tokenId: string, ttlMs: number): string {
    const id = randomId(48)
    const now = Date.now()
    this.db.prepare('DELETE FROM web_sessions WHERE expires_at <= ?').run(now)
    this.db
      .prepare(
        'INSERT INTO web_sessions (id_hash, token_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      )
      .run(hashSecret(id), tokenId, now, now + ttlMs)
    return id
  }

  /** Re-reads the token each time, so revoking it ends the browser session too. */
  authenticateWebSession(id: string | null | undefined): Principal | null {
    if (!id) return null
    const row = this.db
      .prepare(
        `SELECT t.* FROM web_sessions w JOIN tokens t ON t.id = w.token_id
         WHERE w.id_hash = ? AND w.expires_at > ?`,
      )
      .get(hashSecret(id), Date.now())
    return this.live(row)
  }

  deleteWebSession(id: string): void {
    this.db.prepare('DELETE FROM web_sessions WHERE id_hash = ?').run(hashSecret(id))
  }

  // --- audit -----------------------------------------------------------------

  audit(entry: Omit<AuditEntry, 'id' | 'at'>): void {
    this.db
      .prepare(
        'INSERT INTO audit_log (at, actor, role, tenant_id, action, target, ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        Date.now(),
        entry.actor,
        entry.role,
        entry.tenantId,
        entry.action,
        entry.target,
        entry.ip,
      )
  }

  /**
   * Every tenant's rows, or one tenant's own: those written since it was made.
   * An earlier tenant with the same id was somebody else.
   */
  listAudit(tenant?: Tenant, limit = 100, before?: number): AuditEntry[] {
    const where: string[] = []
    const args: unknown[] = []
    if (tenant) {
      where.push('tenant_id = ? AND at >= ?')
      args.push(tenant.id, tenant.createdAt)
    }
    if (before !== undefined) {
      where.push('id < ?')
      args.push(before)
    }
    return this.db
      .prepare(
        `SELECT id, at, actor, role, tenant_id AS tenantId, action, target, ip FROM audit_log
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
      )
      .all(...args, Math.max(1, Math.min(limit, 500))) as AuditEntry[]
  }

  /** Drop rows past their age, then the oldest of any tenant that has too many. */
  pruneAudit(maxAgeMs = AUDIT_MAX_AGE_MS, maxRows = AUDIT_MAX_ROWS): number {
    let dropped = this.db
      .prepare('DELETE FROM audit_log WHERE at < ?')
      .run(Date.now() - maxAgeMs).changes
    const crowded = this.db
      .prepare('SELECT tenant_id AS id FROM audit_log GROUP BY tenant_id HAVING COUNT(*) > ?')
      .all(maxRows) as { id: string | null }[]
    const drop = this.db.prepare(
      `DELETE FROM audit_log WHERE tenant_id IS @id AND id <= (
         SELECT id FROM audit_log WHERE tenant_id IS @id ORDER BY id DESC LIMIT 1 OFFSET @maxRows)`,
    )
    for (const { id } of crowded) dropped += drop.run({ id, maxRows }).changes
    return dropped
  }

  async backup(to: string): Promise<void> {
    await this.db.backup(to)
  }

  healthy(): boolean {
    try {
      this.db.prepare('SELECT 1').get()
      return true
    } catch {
      return false
    }
  }

  close(): void {
    this.db.close()
  }
}
