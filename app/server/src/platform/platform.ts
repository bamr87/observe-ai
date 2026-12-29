// The pieces one server process shares: who may call it, where each tenant's
// data is, and what it counts.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ControlDb, type Principal, type Tenant } from './control-db'
import { TenantStores } from './tenant-stores'
import { createMetrics, type Metrics } from './metrics'
import { randomId } from './tokens'

const LOGIN_CODE_TTL_MS = 2 * 60_000
/** The file a local install keeps its own tokens in; hooks read the same one. */
export const CREDENTIALS_FILE = 'credentials.json'

/** Request bodies one tenant may have in the server's memory at the same time. */
const BODY_BYTES_EACH = 64 * 1024 ** 2
/** Renames, filters, deletes and settings: far more than people make by hand. */
export const CHANGES_PER_MINUTE = 300

export interface Refusal {
  status: 429 | 507
  reason: string
  message: string
}

interface Usage {
  minute: number
  events: number
  bytes: number
  changes: number
}

export interface PlatformOptions {
  dataDir: string
  maxOpenStores?: number
}

export class Platform {
  readonly control: ControlDb
  readonly stores: TenantStores
  readonly metrics: Metrics
  private loginCodes = new Map<string, { tokenId: string; expiresAt: number }>()
  private windows = new Map<string, Usage>()
  private bodies = new Map<string, number>()
  private entered = new Map<string, number>()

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
        // The server, its transcripts and its disk are one person's. Data that is
        // already there is theirs too, so nothing is moved aside.
        this.control.createTenant({
          id: tenant,
          name: 'Local',
          settings: { transcripts: true, maxBytesPerMinute: 0, maxDbBytes: 0 },
        })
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

  /**
   * A single-use code that signs a browser in as `tokenId`. Lives two minutes, or
   * until the same token asks for another.
   */
  issueLoginCode(tokenId: string): string {
    const now = Date.now()
    for (const [code, entry] of this.loginCodes) {
      if (entry.expiresAt <= now || entry.tokenId === tokenId) this.loginCodes.delete(code)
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

  // --- tenants ---------------------------------------------------------------

  /** Files that an earlier tenant with this id left behind are moved aside first. */
  createTenant(input: Parameters<ControlDb['createTenant']>[0]): Tenant {
    return this.control.createTenant(input, () => void this.stores.retire(input.id))
  }

  /** Ends all access and moves the data aside. Returns where to, or null when there was none. */
  deleteTenant(id: string): string | null {
    return this.control.deleteTenant(id, () => this.stores.retire(id))
  }

  /** Operators entering a tenant are recorded, at most once an hour each. */
  recordEntry(who: Principal, tenantId: string, ip: string): void {
    if (who.tenantId !== null) return
    const key = `${who.tokenId} ${tenantId}`
    if (Date.now() - (this.entered.get(key) ?? 0) < 3_600_000) return
    this.entered.set(key, Date.now())
    this.control.audit({
      actor: who.name,
      role: who.role,
      tenantId,
      action: 'tenant.enter',
      target: null,
      ip,
    })
  }

  // --- what one tenant may use -----------------------------------------------

  /**
   * Set aside memory for a request body before reading it. Null when this caller's
   * other requests already hold their share; else the function that gives it back.
   */
  reserveBody(who: string, bytes: number): (() => void) | null {
    const held = this.bodies.get(who) ?? 0
    if (held > 0 && held + bytes > BODY_BYTES_EACH) return null
    this.bodies.set(who, held + bytes)
    return () => {
      const left = (this.bodies.get(who) ?? 0) - bytes
      if (left > 0) this.bodies.set(who, left)
      else this.bodies.delete(who)
    }
  }

  /** Why no event may come in this minute. Asked before a body is read, and after. */
  rateRefusal(tenant: Tenant): Refusal | null {
    const { maxEventsPerMinute, maxBytesPerMinute } = tenant.settings
    const { events, bytes } = this.usage(tenant.id)
    if (maxEventsPerMinute > 0 && events >= maxEventsPerMinute) {
      return {
        status: 429,
        reason: 'rate',
        message: `Over this tenant's limit of ${maxEventsPerMinute} events a minute`,
      }
    }
    if (maxBytesPerMinute > 0 && bytes >= maxBytesPerMinute) {
      return {
        status: 429,
        reason: 'bytes',
        message: `Over this tenant's limit of ${maxBytesPerMinute} bytes a minute`,
      }
    }
    return null
  }

  /** Why this event must be refused, or null when it may come in, and then it counts. */
  ingestRefusal(tenant: Tenant, bytes: number): Refusal | null {
    const refusal = this.rateRefusal(tenant) ?? this.storageRefusal(tenant)
    if (refusal) return refusal
    const now = this.usage(tenant.id)
    now.events++
    now.bytes += bytes
    return null
  }

  /** The same for a change made by a person. Deletes stay possible when storage is full. */
  changeRefusal(tenant: Tenant, method: string): Refusal | null {
    if (++this.usage(tenant.id).changes > CHANGES_PER_MINUTE) {
      return {
        status: 429,
        reason: 'changes',
        message: `Over the limit of ${CHANGES_PER_MINUTE} changes a minute`,
      }
    }
    return method === 'DELETE' ? null : this.storageRefusal(tenant)
  }

  private storageRefusal(tenant: Tenant): Refusal | null {
    const { maxDbBytes } = tenant.settings
    if (maxDbBytes === 0 || this.stores.sizeBytes(tenant.id) < maxDbBytes) return null
    return { status: 507, reason: 'quota', message: 'This tenant has used all of its storage' }
  }

  private usage(tenantId: string): Usage {
    const minute = Math.floor(Date.now() / 60_000)
    let now = this.windows.get(tenantId)
    if (now?.minute !== minute) {
      now = { minute, events: 0, bytes: 0, changes: 0 }
      this.windows.set(tenantId, now)
    }
    return now
  }

  ready(): boolean {
    return this.control.healthy()
  }

  close(): void {
    this.stores.closeAll()
    this.control.close()
  }
}
