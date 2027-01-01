// Where a session's transcript is, once everyone who may forbid it has not.

import { promises as fs } from 'node:fs'
import { config } from '../config'
import type { TenantSettings } from '../platform/settings'
import type { EventStore } from '../storage/types'
import { locateTranscript } from './transcript-path'

export type NoTranscript =
  'server_off' | 'tenant_off' | 'no_transcript' | 'file_not_found' | 'file_too_large'

export type FoundTranscript = { path: string; size: number; mtimeMs: number }

export async function findTranscript(
  store: Pick<EventStore, 'getSessionTranscriptPath'>,
  settings: Pick<TenantSettings, 'transcripts'>,
  sessionId: string,
): Promise<FoundTranscript | NoTranscript> {
  if (!config.transcriptStats.enabled) return 'server_off'
  if (!settings.transcripts) return 'tenant_off'
  const hostPath = await store.getSessionTranscriptPath(sessionId)
  if (!hostPath) return 'no_transcript'
  const path = await locateTranscript(hostPath, config.transcriptStats.bases)
  const stat = path ? await fs.stat(path).catch(() => null) : null
  if (!path || !stat) return 'file_not_found'
  if (stat.size > config.transcriptStats.maxFileBytes) return 'file_too_large'
  return { path, size: stat.size, mtimeMs: stat.mtimeMs }
}
