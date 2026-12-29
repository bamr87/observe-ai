// The pieces one server process shares: who may call it, where each tenant's
// data is, and what it counts.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ControlDb, type Tenant } from './control-db'
import { TenantStores } from './tenant-stores'
import { createMetrics, type Metrics } from './metrics'
import { randomId } from './tokens'

const LOGIN_CODE_TTL_MS = 2 * 60_000
/** The file a local install keeps its own tokens in; hooks read the same one. */
export const CREDENTIALS_FILE = 'credentials.json'

export interface PlatformOptions {
  dataDir: string
  maxOpenStores?: number
}

export class Platform {
  readonly control: ControlDb
  readonly stores: TenantStores
  readonly metrics: Metrics
  private loginCodes = new Map<string, { tokenId: string; expiresAt: number }>()
  private ingestWindows = new Map<string, { minute: number; count: number }>()

  constructor(readonly options: PlatformOptions) {
    this.control = new ControlDb(join(options.dataDir, 'control.db'))
    this.stores = new TenantStores(options.dataDir, options.maxOpenStores)
    this.metrics = createMetrics()
  }

  /**
   * First start. A local install has already written credentials.json beside
   * the databases, and its tokens are adopted. A server started any other way
   * gets one operator token, written to a file that only its owner can read.
   * Tokens are never printed: container logs are kept and shipped.
   */
  bootstrap(log: (line: string) => void = console.log): void {
    const file = join(this.options.dataDir, CREDENTIALS_FILE)
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
      const tenant = String(saved.tenant ?? 'default')
      if (!this.control.getTenant(tenant)) {
        // The server and its transcripts are on one person's machine.
        this.control.createTenant({ id: tenant, name: 'Local', settings: { transcripts: true } })
      }
      this.control.ensureToken(String(saved.operatorToken), {
        tenantId: null,
        role: 'operator',
        name: 'local operator',
      })
      this.control.ensureToken(String(saved.ingestToken), {
        tenantId: tenant,
        role: 'ingest',
        name: 'local hooks',
      })
      return
    }
    if (this.control.countOperators() > 0) return
    const { token } = this.control.createToken({
      tenantId: null,
      role: 'operator',
      name: 'first operator',
    })
    const out = join(this.options.dataDir, 'operator-token')
    writeFileSync(out, `${token}\n`, { mode: 0o600 })
    log(`[platform] First start: the operator token is in ${out}. Store it, then delete the file.`)
  }

  // --- browser login without typing a token ----------------------------------

  /** A single-use code that signs a browser in as `tokenId`. Lives two minutes. */
  issueLoginCode(tokenId: string): string {
    const now = Date.now()
    for (const [code, entry] of this.loginCodes) {
      if (entry.expiresAt <= now) this.loginCodes.delete(code)
    }
    const code = randomId(40)
    this.loginCodes.set(code, { tokenId, expiresAt: now + LOGIN_CODE_TTL_MS })
    return code
  }

  redeemLoginCode(code: string): string | null {
    const entry = this.loginCodes.get(code)
    this.loginCodes.delete(code)
    return entry && entry.expiresAt > Date.now() ? entry.tokenId : null
  }

  // --- ingest limits ---------------------------------------------------------

  /** Why this tenant's next event must be refused, or null when it may come in. */
  ingestRefusal(tenant: Tenant): { status: 429 | 507; reason: string; message: string } | null {
    const { maxEventsPerMinute, maxDbBytes } = tenant.settings
    if (maxEventsPerMinute > 0) {
      const minute = Math.floor(Date.now() / 60_000)
      const window = this.ingestWindows.get(tenant.id)
      const count = window?.minute === minute ? window.count + 1 : 1
      this.ingestWindows.set(tenant.id, { minute, count })
      if (count > maxEventsPerMinute) {
        return {
          status: 429,
          reason: 'rate',
          message: `Over this tenant's limit of ${maxEventsPerMinute} events a minute`,
        }
      }
    }
    if (maxDbBytes > 0 && this.stores.sizeBytes(tenant.id) >= maxDbBytes) {
      return { status: 507, reason: 'quota', message: 'This tenant has used all of its storage' }
    }
    return null
  }

  ready(): boolean {
    return this.control.healthy()
  }

  close(): void {
    this.stores.closeAll()
    this.control.close()
  }
}
