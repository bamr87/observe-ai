// app/server/src/parser.ts
//
// Layer 2 envelope validation. The server only ever inspects identity
// fields, creation hints (_meta), and flags. Payload shape is opaque.
//
// Spec: docs/specs/2026-04-25-three-layer-contract-design.md
//   §"Layer 1 Contract — The Envelope"
//   §"Layer 2 Contract — Server Behavior"

import type { EventEnvelope, EventEnvelopeCreationHints } from './types'
import {
  isId,
  MAX_ID_CHARS,
  MAX_METADATA_CHARS,
  MAX_NAME_CHARS,
  MAX_PATH_CHARS,
  MAX_TEXT_CHARS,
} from './limits'

export interface ValidatedEnvelope {
  envelope: EventEnvelope
  timestamp: number
}

export class EnvelopeValidationError extends Error {
  missingFields: string[]
  constructor(message: string, missingFields: string[]) {
    super(message)
    this.name = 'EnvelopeValidationError'
    this.missingFields = missingFields
  }
}

/**
 * Validate an incoming envelope. The new envelope shape is the only
 * accepted form post-Phase-4: identity fields at the top level,
 * `_meta` for creation hints, `flags` for behavior signals, raw
 * `payload` opaque to the server.
 */
export function validateEnvelope(raw: unknown): ValidatedEnvelope {
  if (!raw || typeof raw !== 'object') {
    throw new EnvelopeValidationError('envelope must be an object', [])
  }

  const candidate = raw as Partial<EventEnvelope>

  const missing: string[] = []
  if (!candidate.agentClass) missing.push('agentClass')
  if (!candidate.sessionId) missing.push('sessionId')
  if (!candidate.agentId) missing.push('agentId')
  if (!candidate.hookName) missing.push('hookName')
  if (candidate.payload === undefined || candidate.payload === null) missing.push('payload')

  if (missing.length > 0) {
    throw new EnvelopeValidationError(
      `envelope missing required fields: ${missing.join(', ')}`,
      missing,
    )
  }

  for (const field of ['agentClass', 'sessionId', 'agentId', 'hookName'] as const) {
    if (!isId(candidate[field])) {
      throw new EnvelopeValidationError(
        `${field} must be one line of text, at most ${MAX_ID_CHARS} characters`,
        [],
      )
    }
  }
  const cwd = pathOf(candidate.cwd, 'cwd')
  const _meta = candidate._meta && tidyHints(candidate._meta)

  const timestamp =
    typeof candidate.timestamp === 'number'
      ? Math.round(clampTimestamp(normalizeTimestamp(candidate.timestamp)))
      : Date.now()

  return { envelope: { ...(candidate as EventEnvelope), cwd, _meta }, timestamp }
}

/** Half a path is another path, so a long one is refused and not cut. */
function pathOf(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length > MAX_PATH_CHARS) {
    throw new EnvelopeValidationError(
      `${field} must be text of at most ${MAX_PATH_CHARS} characters`,
      [],
    )
  }
  return value
}

const cut = (value: unknown, max: number) =>
  typeof value === 'string' ? value.slice(0, max) : null

/** The hints are copied into session, project and agent rows, which every list reads. */
function tidyHints(meta: EventEnvelopeCreationHints): EventEnvelopeCreationHints {
  const { session, project, agent, ...rest } = meta
  const out: EventEnvelopeCreationHints = rest
  if (session) {
    if (JSON.stringify(session.metadata ?? null).length > MAX_METADATA_CHARS) {
      throw new EnvelopeValidationError(
        `_meta.session.metadata must be at most ${MAX_METADATA_CHARS} characters of JSON`,
        [],
      )
    }
    out.session = {
      ...session,
      slug: cut(session.slug, MAX_NAME_CHARS),
      transcriptPath: pathOf(session.transcriptPath, '_meta.session.transcriptPath'),
      startCwd: pathOf(session.startCwd, '_meta.session.startCwd'),
    }
  }
  if (project) {
    out.project = { ...project }
    if (project.slug) out.project.slug = String(project.slug).slice(0, MAX_NAME_CHARS)
  }
  if (agent) {
    out.agent = {
      ...agent,
      name: cut(agent.name, MAX_NAME_CHARS),
      description: cut(agent.description, MAX_TEXT_CHARS),
      type: cut(agent.type, MAX_NAME_CHARS),
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Timestamp clamping
// ---------------------------------------------------------------------------

// Guard against bogus future timestamps. A sentinel like `9999999999999`
// (year 2286) injected by a test fixture — or a misconfigured CLI — will
// poison downstream views that compute session spans (rewind timeline
// blows the pixel budget; session sort orders get thrown off). We allow
// up to 24h in the future to tolerate clock skew / timezone drift, then
// clamp anything further to the ingest time.
const FUTURE_TS_CAP_MS = 24 * 60 * 60 * 1000

// The envelope contract is epoch milliseconds, but some agents (e.g. Python
// clients using `time.time()`) send epoch *seconds* — possibly fractional.
// Read as ms, a seconds value lands in Jan 1970, which mangles timestamps and
// drops the session out of every recent-time window. Disambiguate by
// magnitude: a plausible recent timestamp expressed in seconds lands in
// [1e9, 1e12) (≈ 2001 onward), while the same instant in milliseconds is
// >= 1e12. Only values in that seconds band are scaled up. Anything below 1e9
// is neither a realistic seconds nor ms timestamp for an agent session (it's a
// test fixture or sentinel), so it's left untouched rather than mangled;
// clampTimestamp still guards the upper extreme.
const SECONDS_MIN = 1e9
const MS_THRESHOLD = 1e12

export function normalizeTimestamp(ts: number): number {
  if (ts >= SECONDS_MIN && ts < MS_THRESHOLD) return Math.round(ts * 1000)
  return ts
}

export function clampTimestamp(ts: number): number {
  const now = Date.now()
  if (!Number.isFinite(ts)) return now
  if (ts > now + FUTURE_TS_CAP_MS) {
    console.warn(
      `[parser] Clamping future timestamp ${ts} (>${FUTURE_TS_CAP_MS / 3600000}h ahead) to now=${now}`,
    )
    return now
  }
  return ts
}
