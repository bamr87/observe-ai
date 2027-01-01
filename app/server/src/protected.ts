// Apply before writing or broadcasting an event. Keep only safe field labels
// in the audit trail. Never copy input values into an alert or diagnostic.
import type { EventEnvelope } from './types'
import { isSecretName, redactText } from './platform/redact'

const marker =
  /<(?:redacted|masked)>|\[(?:redacted(?:[: ][^\]\n]{0,64})?|masked(?:[: ][^\]\n]{0,64})?|sensitive or binary content omitted|output omitted for sensitive command|withheld)\]/i
const privateBlock =
  /-----BEGIN [^\n]{0,40}PRIVATE KEY|"(?:encrypted_content|internal_chat_message_metadata_passthrough|reasoning_content)"\s*:|"(?:type|role)"\s*:\s*"(?:reasoning|system|developer|thinking|session_meta|turn_context)"|<system-reminder>|<private_reasoning>|\x00/i
const protectedKey =
  /^(?:env|environment|headers|cookies?|auth|apiKey|apikey|accessToken|refreshToken|secretKey|clientSecret|sessionCookie|authToken|password|passphrase|passwordHash|privateKey|encrypted_content|internal_chat_message_metadata_passthrough|reasoning|thinking|system_prompt|system_instructions|base_instructions|developer_instructions|instructions|stdin|chars|ssn|social_security_number|credit_card|card_number|cvv|email|phone|home_address)$/i
const assignment =
  /(\b[\w.-]{0,48}(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|cookie|authorization|ingest|viewer)s?["']?\s{0,5}[:=]\s{0,5})(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi
const cli =
  /((?:--(?:token|api-key|secret|password|cookie|auth|user)|-u)\s+)(?:"[^"\n]*"|'[^'\n]*'|\S+)/gi
const header = /\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:[^\n]*/gi
const link =
  /([?#&](?:code|token|key|signature|sig|auth|access_token|refresh_token|x-amz-signature)=)[^\s&#"']+/gi
const inlineSecret =
  /\b((?:password|passphrase|secret|(?:access |api )?(?:key|token))\s+is\s+)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi
const email = /[\w.+-]{1,80}@[\w.-]{1,180}\.[A-Za-z]{2,24}\b/g
const ssn = /\b\d{3}-\d{2}-\d{4}\b/g
const phone = /(?:\+1[ .-]?)?(?:\(\d{3}\) ?|\b\d{3}[ .-])\d{3}[ .-]\d{4}\b/g
const card = /\b(?:\d[ -]?){12,18}\d\b/g
const binary = /(?:data:[^,\n]{0,128};base64,|(?:^|[^a-zA-Z0-9+/])[a-zA-Z0-9+/]{2048})/
const fields = new Set([
  'prompt',
  'message',
  'last_assistant_message',
  'command_text',
  'exec_script',
  'command_output',
  'command_stderr',
  'command_cwd',
  'error',
  'input',
  'result',
  'context',
  'usage',
  'model',
  'tool_name',
  'tool_use_id',
  'tool_input',
  'tool_response',
  'user_message',
  'assistant_response',
  'response_text',
])

function scrub(value: string): string {
  if (privateBlock.test(value) || (value.length > 2048 && binary.test(value)))
    return '[redacted:private content]'
  // Remove terminal styling before matching split credentials.
  let text = value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
  if (text.includes('@')) text = text.replace(email, '[redacted:email]')
  text = text
    .replace(header, '[redacted:header]')
    .replace(/\b(?:Bearer|Basic)\s+[\w./+=~-]+/gi, '[redacted:authorization]')
    .replace(inlineSecret, '$1[redacted]')
    .replace(link, '$1[redacted:link]')
    .replace(assignment, (match, key: string) =>
      /tokens["']?\s*[:=]\s*\d+$/i.test(match) ? match : key + '[redacted]',
    )
    .replace(cli, '$1[redacted]')
    .replace(ssn, '[redacted:ssn]')
    .replace(phone, '[redacted:phone]')
    .replace(card, (number) => {
      const digits = number.replace(/\D/g, '')
      if (!/^(?:[3456]|22)/.test(digits)) return number
      const sum = [...digits]
        .reverse()
        .reduce((n, d, i) => n + (i % 2 ? Number(d) * 2 - (Number(d) > 4 ? 9 : 0) : Number(d)), 0)
      return sum % 10 === 0 ? '[redacted:payment]' : number
    })
  return redactText(text, () => undefined)
}

export function protect(event: EventEnvelope) {
  const masked = new Set<string>()
  const visit = (v: unknown, label: string, depth = 0): unknown => {
    if (depth > 48) {
      masked.add(label)
      return '[redacted:depth]'
    }
    if (typeof v === 'string') {
      const text = scrub(v)
      if (marker.test(text) || marker.test(v)) masked.add(label)
      return text
    }
    if (!v || typeof v !== 'object') return v
    if (Array.isArray(v)) return v.map((x) => visit(x, label, depth + 1))
    const obj = v as Record<string, unknown>
    if (obj.withheld === true) masked.add(label)
    if (
      typeof obj.type === 'string' &&
      /^(?:reasoning|thinking|redacted_thinking|image|input_image|audio|input_audio|file_attachment)$/.test(
        obj.type,
      )
    ) {
      masked.add(label)
      return '[redacted:private block]'
    }
    return Object.fromEntries(
      Object.entries(obj).map(([key, val]) => {
        const safe = scrub(key)
        const part = depth === 0 && fields.has(key) ? key : label
        if (key !== safe || marker.test(safe)) masked.add(part)
        if (val != null && val !== '' && (isSecretName(key) || protectedKey.test(key))) {
          masked.add(part)
          return [safe, '[redacted:private field]']
        }
        return [safe, visit(val, part, depth + 1)]
      }),
    )
  }
  const { masked_fields: prior, ...rest } = event.payload
  // A single result may be displayed in a summary and in full details.
  // Apply the stricter decision across every copy.
  if (rest.result === '[redacted:protected content]') {
    for (const key of ['command_output', 'command_stderr', 'error']) {
      if (rest[key] != null) rest[key] = '[redacted:protected content]'
    }
    if (rest.context && typeof rest.context === 'object') {
      const context = { ...rest.context } as Record<string, unknown>
      for (const key of ['error', 'errorDetails', 'error_details', 'metadata']) {
        if (context[key] != null) context[key] = '[redacted:protected content]'
      }
      rest.context = context
    }
  }
  // A separately sliced prompt can end mid-credential. Derive it again
  // from the protected full string after masking.
  const full = rest.prompt ?? rest.last_assistant_message
  if (
    typeof full === 'string' &&
    typeof rest.message === 'string' &&
    full.startsWith(rest.message)
  ) {
    rest.message = scrub(full).slice(0, 240)
  }
  const payload = visit(rest, 'event') as Record<string, unknown>
  const meta = event._meta ? (visit(event._meta, 'metadata') as EventEnvelope['_meta']) : undefined
  const cwd = event.cwd ? (visit(event.cwd, 'working directory') as string) : event.cwd
  if (Array.isArray(prior))
    for (const item of prior)
      if (
        typeof item === 'string' &&
        (fields.has(item) || ['event', 'metadata', 'working directory'].includes(item))
      )
        masked.add(item)
  if (masked.size) payload.masked_fields = Array.from(masked).sort()
  return { ...event, payload, cwd, ...(meta ? { _meta: meta } : {}) }
}
