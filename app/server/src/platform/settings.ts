// Per-tenant settings: defaults, bounds, and who may change which.

export type ContentMode = 'redacted' | 'metadata' | 'full'

export interface TenantSettings {
  /** Events older than this are deleted. 0 keeps them forever. */
  retentionDays: number
  /** redacted: secrets masked. metadata: no prompt, input or output text. full: stored as sent. */
  content: ContentMode
  /** Ingest rate limits. 0 is no limit. */
  maxEventsPerMinute: number
  maxBytesPerMinute: number
  /** Ingest stops when the tenant's database reaches this size. 0 is no limit. */
  maxDbBytes: number
  /** Read token and cost figures from transcripts on the server's own disk. */
  transcripts: boolean
}

export const DEFAULT_SETTINGS: TenantSettings = {
  retentionDays: 90,
  content: 'redacted',
  maxEventsPerMinute: 6000,
  maxBytesPerMinute: 256 * 1024 ** 2,
  maxDbBytes: 10 * 1024 ** 3,
  transcripts: false,
}

/** What a tenant's own admin may change. The rest are the operator's. */
const TENANT_KEYS: ReadonlySet<string> = new Set(['retentionDays', 'content'])

export class SettingsError extends Error {}

const wholeNumber = (key: string, value: unknown, max: number): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    throw new SettingsError(`${key} must be a whole number from 0 to ${max}`)
  }
  return value
}

/** Validate a partial update. Throws SettingsError; never drops a key silently. */
export function parseSettingsPatch(raw: unknown, byOperator: boolean): Partial<TenantSettings> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SettingsError('settings must be an object')
  }
  const out: Partial<TenantSettings> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in DEFAULT_SETTINGS)) throw new SettingsError(`unknown setting: ${key}`)
    if (!byOperator && !TENANT_KEYS.has(key)) {
      throw new SettingsError(`${key} can only be changed by the platform operator`)
    }
    switch (key as keyof TenantSettings) {
      case 'retentionDays':
        out.retentionDays = wholeNumber(key, value, 3650)
        break
      case 'maxEventsPerMinute':
        out.maxEventsPerMinute = wholeNumber(key, value, 1_000_000)
        break
      case 'maxBytesPerMinute':
      case 'maxDbBytes':
        out[key as 'maxBytesPerMinute' | 'maxDbBytes'] = wholeNumber(
          key,
          value,
          Number.MAX_SAFE_INTEGER,
        )
        break
      case 'content':
        if (value !== 'redacted' && value !== 'metadata' && value !== 'full') {
          throw new SettingsError('content must be redacted, metadata or full')
        }
        out.content = value
        break
      case 'transcripts':
        if (typeof value !== 'boolean') throw new SettingsError('transcripts must be true or false')
        out.transcripts = value
        break
    }
  }
  return out
}
