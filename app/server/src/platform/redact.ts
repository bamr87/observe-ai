// What an event is allowed to contain before it is stored, broadcast or logged.
//
// Hook payloads hold whatever the agent saw: file contents, command output and
// environment dumps. In the default mode anything shaped like a credential is
// masked here, so the raw value never reaches the disk. This recognises known
// formats and telling names. It cannot recognise every secret, which is why the
// `metadata` mode, which keeps no free text at all, also exists.
//
// Every pattern runs in linear time. The lookbehinds stop a match from starting
// inside a longer run, so hostile input cannot make one tenant's event hold up
// the others (redact.test.ts times the worst cases).

import type { ContentMode } from './settings'
import type { EventEnvelope } from '../types'

const NOT_INSIDE = '(?<![A-Za-z0-9_-])'
const token = (body: string) => new RegExp(NOT_INSIDE + body, 'g')

const TOKEN_FORMATS: Array<[kind: string, rx: RegExp]> = [
  [
    'private-key',
    /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  ],
  ['observe-ai-token', token('oai_[a-z0-9]{12}_[A-Za-z0-9_-]{43}')],
  ['anthropic-key', token('sk-ant-[A-Za-z0-9_-]{16,}')],
  ['api-key', token('sk-(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{20,}')],
  ['github-token', token('(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})')],
  ['gitlab-token', token('glpat-[A-Za-z0-9_-]{20,}')],
  ['slack-token', token('xox[abeoprs]-[A-Za-z0-9-]{10,}')],
  ['slack-webhook', /(?<=hooks\.slack\.com\/(?:services|workflows)\/)[A-Za-z0-9/_-]{20,}/g],
  ['aws-key-id', token('(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])')],
  ['google-key', token('AIza[0-9A-Za-z_-]{35}')],
  ['google-token', token('ya29\\.[0-9A-Za-z_-]{20,}')],
  ['npm-token', token('npm_[A-Za-z0-9]{36}')],
  ['pypi-token', token('pypi-[A-Za-z0-9_-]{50,}')],
  ['hugging-face-token', token('hf_[A-Za-z0-9]{30,}')],
  ['stripe-key', token('[rs]k_(?:live|test)_[A-Za-z0-9]{16,}')],
  ['jwt', token('eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}')],
]

const AUTH_HEADER = /\b((?:bearer|basic)\s{1,4})([A-Za-z0-9._~+/=-]{16,})/gi
const URL_PASSWORD = /(:\/\/[^\s:/@"'<>\\]{0,200}:)([^\s@/"'<>\\]{1,500})(?=@)/g
const ASSIGNMENT =
  /((?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)s?[A-Za-z0-9_]{0,20}["'\\]{0,4}\s{0,4}[:=]\s{0,4})(["'\\]{0,4})([^\s"'\\,;(){}<>[\]]{8,})/gi

const SECRET_NAME =
  /(?:^|_)(?:password|passwd|passphrase|secret|token|api_?key|access_?key|private_?key|client_?secret|credentials?|authorization|cookie)$/

/** Matches a field name, whichever way it is written: apiKey, API_KEY, api-key. */
export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(
    name
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/-/g, '_')
      .toLowerCase(),
  )
}

export function mask(kind: string): string {
  return `[redacted:${kind}]`
}

/** Source code says `token = getToken()` far more often than it holds a token. */
function looksLikeSecret(key: string, quote: string, value: string): boolean {
  if (value.startsWith('[redacted:') || /^(?:process\.env|os\.environ|\$|%|\*+$)/.test(value)) {
    return false
  }
  if (/^[0-9.]+$/.test(value) && /tokens?/i.test(key)) return false // a count
  const isEnvName = /^[A-Z0-9_]+["'\\]*\s*[:=]\s*$/.test(key)
  return isEnvName || quote !== '' || /[0-9]/.test(value)
}

export function redactText(text: string, onHit: () => void): string {
  if (text.length < 8) return text
  let out = text
  for (const [kind, rx] of TOKEN_FORMATS) {
    out = out.replace(rx, () => {
      onHit()
      return mask(kind)
    })
  }
  out = out.replace(AUTH_HEADER, (all, lead: string, value: string) => {
    if (value.startsWith('[redacted:')) return all
    onHit()
    return lead + mask('credential')
  })
  out = out.replace(URL_PASSWORD, (_all, lead: string) => {
    onHit()
    return lead + mask('password')
  })
  return out.replace(ASSIGNMENT, (all, key: string, quote: string, value: string) => {
    if (!looksLikeSecret(key, quote, value)) return all
    onHit()
    return key + quote + mask('secret')
  })
}

const MAX_DEPTH = 64

/** Mask every string inside a JSON value. The input is left as it was. */
export function redactValue(value: unknown, onHit: () => void, secret = false, depth = 0): unknown {
  if (typeof value === 'string') {
    if (!secret || value === '') return redactText(value, onHit)
    onHit()
    return mask('secret')
  }
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_DEPTH) return mask('too-deep')
  if (Array.isArray(value)) return value.map((v) => redactValue(v, onHit, secret, depth + 1))
  // Entries, not assignment: a key named __proto__ must stay an ordinary key.
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      redactText(k, onHit),
      redactValue(v, onHit, secret || isSecretName(k), depth + 1),
    ]),
  )
}

/** Payload fields that name or time an event and never carry what was said. */
const METADATA_FIELDS = new Set([
  'session_id',
  'agent_id',
  'agent_type',
  'parent_agent_id',
  'hook_event_name',
  'event_name',
  'tool_name',
  'tool_use_id',
  'turn_id',
  'permission_mode',
  'cwd',
  'model',
  'source',
  'trigger',
  'effort',
  'status',
  'notification_type',
  'timestamp',
])
const COUNTER_FIELDS = new Set(['usage', 'token_usage', 'context_window', 'cost'])

const withheld = (value: unknown) => ({ withheld: true, chars: JSON.stringify(value)?.length ?? 0 })

/** Numbers and booleans, plus the listed names. All other text is replaced by its length. */
function metadataOnly(payload: Record<string, unknown>): Record<string, unknown> {
  const numbersOnly = (v: unknown): unknown =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === 'number'))
      : withheld(v)
  return Object.fromEntries(
    Object.entries(payload).map(([key, value]) => {
      if (value === null || typeof value === 'number' || typeof value === 'boolean') {
        return [key, value]
      }
      if (typeof value === 'string' && METADATA_FIELDS.has(key)) return [key, value.slice(0, 1024)]
      if (COUNTER_FIELDS.has(key)) return [key, numbersOnly(value)]
      return [key, withheld(value)]
    }),
  )
}

/**
 * A PostToolBatch repeats, in full, tool calls that each arrived as their own
 * PostToolUse a moment earlier. Keep what names them and drop the second copy:
 * on a busy install those copies were 40% of the database.
 */
function withoutRepeats(payload: Record<string, unknown>): Record<string, unknown> {
  const slim = (calls: unknown) =>
    Array.isArray(calls)
      ? calls.map((call) =>
          call && typeof call === 'object'
            ? Object.fromEntries(
                Object.entries(call).map(([k, v]) => [
                  k,
                  v && typeof v === 'object' ? withheld(v) : v,
                ]),
              )
            : call,
        )
      : calls
  const out = { ...payload }
  for (const key of ['tool_uses', 'tool_calls']) if (key in out) out[key] = slim(out[key])
  return out
}

/**
 * Apply a tenant's content mode to an event. Ids and flags are never touched:
 * they are what ties the event to its session.
 */
export function applyContentMode(
  envelope: EventEnvelope,
  mode: ContentMode,
): { envelope: EventEnvelope; redactions: number } {
  if (mode === 'full') return { envelope, redactions: 0 }
  let redactions = 0
  const hit = () => void redactions++

  const payload =
    mode === 'metadata'
      ? metadataOnly(envelope.payload)
      : envelope.hookName === 'PostToolBatch'
        ? withoutRepeats(envelope.payload)
        : envelope.payload
  let meta = envelope._meta
  if (mode === 'metadata' && meta) {
    // Agent names and descriptions are written from the prompt.
    meta = {
      ...meta,
      ...(meta.agent ? { agent: { type: meta.agent.type ?? null } } : {}),
      ...(meta.session
        ? {
            session: {
              transcriptPath: meta.session.transcriptPath ?? null,
              startCwd: meta.session.startCwd ?? null,
            },
          }
        : {}),
    }
  }
  return {
    envelope: {
      ...envelope,
      payload: redactValue(payload, hit) as Record<string, unknown>,
      ...(meta ? { _meta: redactValue(meta, hit) as EventEnvelope['_meta'] } : {}),
    },
    redactions,
  }
}
