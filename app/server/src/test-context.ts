// What the gate puts on a request, for tests that mount one router by itself.

import type { Tenant, Principal } from './platform/control-db'
import type { Platform } from './platform/platform'
import { createMetrics } from './platform/metrics'
import { DEFAULT_SETTINGS } from './platform/settings'

export const testPrincipal: Principal = {
  tokenId: 'testtoken000',
  name: 'test',
  role: 'operator',
  tenantId: null,
}

export const testTenant: Tenant = {
  id: 'test',
  name: 'Test',
  status: 'active',
  settings: { ...DEFAULT_SETTINGS, transcripts: true },
  createdAt: 0,
}

export const testPlatform = () =>
  ({
    metrics: createMetrics(),
    ingestRefusal: () => null,
    ready: () => true,
  }) as unknown as Platform
