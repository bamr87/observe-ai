// One SQLite database per tenant, opened on demand.
//
//   <data>/tenants/<tenant id>/observe.db
//
// Isolation is structural: a request is handed the store of the one tenant it
// was authorised for, and upstream's queries run against that file unchanged.
// There is no tenant column that a query could forget to filter on.

import { chmodSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { SqliteAdapter } from '../storage/sqlite-adapter'
import { TENANT_ID_RX } from './control-db'

interface Entry {
  store: SqliteAdapter
  /** Which file is open. The path alone does not say: see acquire(). */
  inode: number
  users: number
  lastUsed: number
  /** Replaced while in use; closed by whoever releases it last. */
  stale?: boolean
}

export interface StoreLease {
  store: SqliteAdapter
  dbPath: string
  release: () => void
}

const inodeOf = (path: string): number => {
  try {
    return statSync(path).ino
  } catch {
    return -1
  }
}

export class TenantStores {
  private open = new Map<string, Entry>()
  private root: string

  constructor(
    dataDir: string,
    private maxOpen = 64,
  ) {
    this.root = resolve(dataDir, 'tenants')
  }

  dir(tenantId: string): string {
    // The id reaches a path, so it is checked here too and not only on create.
    if (!TENANT_ID_RX.test(tenantId)) throw new Error('invalid tenant id')
    return join(this.root, tenantId)
  }

  dbPath(tenantId: string): string {
    return join(this.dir(tenantId), 'observe.db')
  }

  exists(tenantId: string): boolean {
    return existsSync(this.dbPath(tenantId))
  }

  /** Bytes on disk, the write-ahead log included. */
  sizeBytes(tenantId: string): number {
    let total = 0
    for (const suffix of ['', '-wal']) {
      try {
        total += statSync(this.dbPath(tenantId) + suffix).size
      } catch {
        // not created yet
      }
    }
    return total
  }

  acquire(tenantId: string): StoreLease {
    const path = this.dbPath(tenantId)
    let entry = this.open.get(tenantId)
    // The admin CLI works on these files from another process. If the tenant was
    // deleted there, this handle still reads the old file, and a new tenant with
    // the same id would be shown the old one's data.
    if (entry && entry.inode !== inodeOf(path)) {
      this.letGo(tenantId)
      entry = undefined
    }
    if (!entry) {
      mkdirSync(this.dir(tenantId), { recursive: true, mode: 0o700 })
      const store = new SqliteAdapter(path)
      chmodSync(path, 0o600)
      entry = { store, inode: inodeOf(path), users: 0, lastUsed: 0 }
      this.open.set(tenantId, entry)
    }
    entry.users++
    entry.lastUsed = Date.now()
    this.closeIdle()
    const held = entry
    let released = false
    return {
      store: held.store,
      dbPath: path,
      release: () => {
        if (released) return
        released = true
        held.users--
        if (held.stale && held.users === 0) held.store.close()
      },
    }
  }

  /** Forget a store. One in use is closed by the last request that holds it. */
  private letGo(tenantId: string): void {
    const entry = this.open.get(tenantId)
    if (!entry) return
    this.open.delete(tenantId)
    if (entry.users === 0) entry.store.close()
    else entry.stale = true
  }

  /** Close the longest-idle stores over the limit. One in use is never closed. */
  private closeIdle(): void {
    if (this.open.size <= this.maxOpen) return
    const idle = [...this.open].filter(([, e]) => e.users === 0)
    idle.sort((a, b) => a[1].lastUsed - b[1].lastUsed)
    for (const [id, entry] of idle.slice(0, this.open.size - this.maxOpen)) {
      entry.store.close()
      this.open.delete(id)
    }
  }

  openCount(): number {
    return this.open.size
  }

  /**
   * Move a deleted tenant's directory aside. The files are kept, under
   * <data>/deleted/, until an operator removes them. A request that is still
   * running keeps its open file and finishes there: the move does not wait for
   * it, because a slow client could otherwise keep a tenant from being deleted.
   */
  retire(tenantId: string): string | null {
    this.letGo(tenantId)
    if (!existsSync(this.dir(tenantId))) return null
    const parent = resolve(this.root, '..', 'deleted')
    mkdirSync(parent, { recursive: true, mode: 0o700 })
    const to = join(parent, `${tenantId}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
    renameSync(this.dir(tenantId), to)
    return to
  }

  closeAll(): void {
    for (const [, entry] of this.open) entry.store.close()
    this.open.clear()
  }
}
