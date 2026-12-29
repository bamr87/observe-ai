// The tenant and platform administration calls behind the settings tabs.

import { fetchJson } from '@/lib/api-client'
import type { TenantBrief } from '@/lib/tenant'

export type ContentMode = 'redacted' | 'metadata' | 'full'

export interface TenantSettings {
  retentionDays: number
  content: ContentMode
  maxEventsPerMinute: number
  maxBytesPerMinute: number
  maxDbBytes: number
  transcripts: boolean
}

export interface TenantDetail extends TenantBrief {
  settings: TenantSettings
  createdAt: number
  sizeBytes: number
}

export interface TokenInfo {
  id: string
  name: string
  role: string
  createdAt: number
  expiresAt: number | null
  lastUsedAt: number | null
  revokedAt: number | null
}

export interface AuditEntry {
  id: number
  at: number
  actor: string
  role: string
  action: string
}

const send = <T>(method: string, path: string, body?: unknown) =>
  fetchJson<T>(path, { method, body: body === undefined ? undefined : JSON.stringify(body) })
const id = encodeURIComponent

export const adminApi = {
  tenant: () => fetchJson<TenantDetail>('/tenant'),
  saveSettings: (patch: Partial<TenantSettings>) =>
    send<TenantSettings>('PATCH', '/tenant/settings', patch),
  tokens: () => fetchJson<TokenInfo[]>('/tenant/tokens'),
  createToken: (body: { name: string; role: string; expiresInDays?: number }) =>
    send<TokenInfo & { token: string }>('POST', '/tenant/tokens', body),
  revokeToken: (tokenId: string) => send('DELETE', `/tenant/tokens/${id(tokenId)}`),
  audit: () => fetchJson<AuditEntry[]>('/tenant/audit?limit=50'),

  tenants: () => fetchJson<TenantDetail[]>('/platform/tenants'),
  createTenant: (body: { id: string; name: string }) =>
    send<TenantDetail>('POST', '/platform/tenants', body),
  updateTenant: (
    tenantId: string,
    patch: { status?: TenantBrief['status']; settings?: Partial<TenantSettings> },
  ) => send<TenantDetail>('PATCH', `/platform/tenants/${id(tenantId)}`, patch),
}
