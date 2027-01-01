// Deletes events past each tenant's retention period.

import type { Platform } from './platform'

const EVERY_MS = 3_600_000
const BATCH = 1000

/** Yield between batches: SQLite calls block, and other tenants are waiting. */
const breathe = () => new Promise<void>((done) => setImmediate(done))

export async function sweepTenant(platform: Platform, tenantId: string, days: number) {
  const lease = platform.stores.acquire(tenantId)
  try {
    const cutoff = Date.now() - days * 86_400_000
    let events = 0
    for (;;) {
      const removed = lease.store.pruneEvents(cutoff, BATCH)
      events += removed
      if (removed === 0) break
      await breathe()
    }
    const sessions = lease.store.pruneEmptySessions(cutoff)
    lease.store.machines.prune(cutoff)
    while (lease.store.releasePages(2000)) await breathe()
    if (events) platform.metrics.pruned.inc({ tenant: tenantId }, events)
    return { events, sessions }
  } finally {
    lease.release()
  }
}

export async function sweep(platform: Platform): Promise<void> {
  try {
    platform.control.pruneAudit()
  } catch (err) {
    console.error('[retention] audit log failed:', err)
  }
  for (const tenant of platform.control.listTenants()) {
    const days = tenant.settings.retentionDays
    if (!platform.stores.exists(tenant.id)) continue
    try {
      const lease = platform.stores.acquire(tenant.id)
      try {
        lease.store.reconcileSessions()
      } finally {
        lease.release()
      }
      if (days <= 0) continue
      const { events, sessions } = await sweepTenant(platform, tenant.id, days)
      if (events || sessions) {
        console.log(`[retention] ${tenant.id}: deleted ${events} events, ${sessions} sessions`)
      }
    } catch (err) {
      // One tenant's failure must not stop the rest.
      console.error(`[retention] ${tenant.id} failed:`, err)
    }
  }
}

export function startRetention(platform: Platform): () => void {
  const run = () => void sweep(platform)
  const first = setTimeout(run, 30_000)
  const timer = setInterval(run, EVERY_MS)
  return () => {
    clearTimeout(first)
    clearInterval(timer)
  }
}
