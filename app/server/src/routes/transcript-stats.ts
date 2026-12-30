import { Hono } from 'hono'
import type { EventStore } from '../storage/types'
import { config } from '../config'
import { findTranscript, type NoTranscript } from '../services/session-transcript'
import { parseSessionTranscripts } from '../transcript-parser'
import type { Tenant } from '../platform/control-db'
import { redactValue } from '../platform/redact'

type Env = { Variables: { store: EventStore; tenant: Tenant } }

const refusals: Record<NoTranscript, () => [status: 404 | 413, error: string, message: string]> = {
  server_off: () => [
    404,
    'disabled',
    'Transcript parsing is disabled. Unset OBSERVE_AI_TRANSCRIPT_STATS (or remove the =0 override) on the server to re-enable.',
  ],
  tenant_off: () => [404, 'disabled', 'Reading transcripts is turned off for this tenant.'],
  no_transcript: () => [404, 'no_transcript', 'No transcript path found for session.'],
  file_not_found: () => [404, 'file_not_found', 'Transcript file not found.'],
  file_too_large: () => [
    413,
    'file_too_large',
    `Transcript file exceeds the ${Math.round(
      config.transcriptStats.maxFileBytes / 1024 / 1024,
    )} MB safety cap.`,
  ],
}

const router = new Hono<Env>()

router.get('/sessions/:sessionId/transcript-stats', async (c) => {
  const { settings } = c.get('tenant')
  const sessionId = c.req.param('sessionId')
  const store = c.get('store')
  const found = await findTranscript(store, settings, sessionId)
  if (typeof found === 'string') {
    const [status, error, message] = refusals[found]()
    return c.json({ error, message }, status)
  }

  try {
    const stats = await parseSessionTranscripts(sessionId, store, found.path)
    // The figures come from counters, but each prompt carries its text.
    if (settings.content === 'metadata') {
      return c.json({ ...stats, prompts: stats.prompts.map((p) => ({ ...p, text: '' })) }, 200)
    }
    return c.json(settings.content === 'full' ? stats : redactValue(stats, () => {}), 200)
  } catch (err: any) {
    // The detail names files on the server, so it goes to the log only.
    console.error(`[transcript-stats] ${c.get('tenant').id}:`, err)
    if (err?.code === 'EACCES') {
      return c.json(
        {
          error: 'file_unreadable',
          message: 'The server is not allowed to read this transcript file.',
        },
        403,
      )
    }
    return c.json({ error: 'parse_error', message: 'The transcript could not be read.' }, 500)
  }
})

export default router
