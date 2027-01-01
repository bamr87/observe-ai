// Local review only. Never send candidate text, excerpts or stable fingerprints to the UI.
// These heuristics prioritize an existing flag. They never change ingestion or masking.
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

const formats = [
  ['Anthropic credential', /\bsk-ant-[\w-]{16,}/g],
  ['API credential', /\bsk-(?!ant-)(?=[\w-]*\d)[\w-]{20,}/g],
  [
    'Provider token',
    /\b(?:gh[pousr]_[\w]{30,}|github_pat_[\w]{40,}|glpat-[\w-]{20,}|xox[abeoprs]-[\w-]{10,}|hf_[a-zA-Z0-9]{30,}|npm_\w{36}|AIza[\w-]{35}|ya29\.[\w-]{20,}|[rs]k_(?:live|test)_[\w]{16,}|oai_[a-z0-9]{12}_[\w-]{43}|phx_[\w-]{20,})/g,
  ],
  ['AWS access key ID', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['JWT', /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g],
  [
    'Private key block',
    /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[A-Za-z0-9+/=\s]{120,}-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g,
  ],
]
const named = [
  ['Authorization value', /\b(?:Bearer|Basic)[ \t]+([\w./+=~-]{10,})/gi],
  [
    'Credential assignment',
    /\b[\w.-]{0,48}(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?key|token|credential|cookie|authorization)["']?[ \t]{0,5}[:=][ \t]{0,5}["']?([\w./+=~-]{8,512})/gi,
  ],
  [
    'Command credential',
    /--(?:token|api-key|secret|password|cookie|auth)\s+["']?([\w./+=~-]{8,512})/gi,
  ],
  [
    'URL credential',
    /(?:[?&#](?:token|access_token|auth|key|signature|sig|x-amz-signature)=|:\/\/[^\s:/@"'<>\\]{0,200}:)([\w.+%=~-]{8,512})/gi,
  ],
]
const email = /[\w.+-]{1,80}@[\w.-]{1,180}\.[a-z]{2,24}\b/gi
const example =
  /(?:example|placeholder|^dummy|^fake|^mock|^sample|^fixture|^your[_-]|fake[-_]|dummy[-_]|^sk_test_|^rk_test_|123456789|abcdefgh|([a-z\d]{1,4})\1{3,})/i
const utility =
  /\b(?:sort|git|journalctl|podman|env|date|diff|python3?|systemctl|docker|sudo|id|ps)\b[^;|&\n]{0,40}\s-u\s+$|\b(?:systemctl|systemd-run|journalctl|podman|docker)\b[^\n;&|]{0,70}--user\s+$/
const tokenCount =
  /\b(?:max_output_tokens|input_tokens|output_tokens|total_tokens|cache_read_tokens|cached_input_tokens|max_tokens|context_tokens|reasoning_tokens|cache_creation_input_tokens|cache_read_input_tokens|reasoning_output_tokens)["']?\s*[:=]\s*$/
const rank = { high: 3, review: 2, precaution: 1, likely: 0 }
function* strings(value) {
  if (typeof value === 'string') yield value
  else if (value && typeof value === 'object')
    for (const v of Object.values(value)) yield* strings(v)
}
function markerReason(reasons) {
  if (reasons.some((r) => ['payment', 'ssn', 'phone', 'email'].includes(r)))
    return ['review', 'Personal data pattern']
  if (
    reasons.some((r) =>
      [
        'protected content',
        'private block',
        'private content',
        'private field',
        'collector precaution',
        'non-text or excluded private block',
      ].includes(r),
    )
  )
    return ['precaution', 'Protected content']
  return ['review', 'Unresolved pattern']
}

// A stable, keyed local identity joins repeats without retaining the candidate.
export function analyze(entry, stored, originals, secret, locate) {
  const groups = new Map()
  const fingerprint = (kind, x) =>
    createHmac('sha256', secret)
      .update(kind + '\0' + x)
      .digest('hex')
  const storedValues = [...strings(stored)]
  const saved = JSON.stringify(stored).replaceAll('\\"', '"')
  const add = (level, label, kind, value, field) => {
    const key = fingerprint(kind, value)
    if (kind === 'value' && locate) locate(key, value)
    const old = groups.get(key)
    const via =
      entry.provider === 'ollama' && entry.hook === 'Inference' && stored.context?.status > 0
        ? field === 'prompt'
          ? 'Local model request'
          : field === 'result'
            ? 'Local model response'
            : null
        : null
    if (old && rank[old.level] >= rank[level]) {
      if (via) old.via = via
      return
    }
    groups.set(key, {
      key,
      level,
      label,
      kind,
      storage:
        kind === 'value'
          ? storedValues.some((text) => text.includes(value))
            ? 'present'
            : 'absent'
          : 'unknown',
      via,
    })
  }
  let overflow = false
  const candidate = (level, label, value, field) => {
    if (groups.size >= 64) {
      overflow = true
      return
    }
    add(level, label, 'value', value, field)
  }
  const matched = new Set()
  for (const field of entry.fields) {
    for (const text of strings(originals[field])) {
      for (const [label, rx] of formats)
        for (const m of text.matchAll(rx)) {
          const demo = example.test(m[0])
          candidate(
            demo ? 'likely' : 'high',
            demo ? 'Example-like ' + label.toLowerCase() : label,
            m[0],
            field,
          )
          matched.add(m[0])
        }
      for (const [label, rx] of named)
        for (const m of text.matchAll(rx)) {
          const x = m[1]
          // A blank shell assignment ends at whitespace. The next setting
          // is a separate argument, even when its value resembles a token.
          if (
            label === 'Credential assignment' &&
            /=\s+$/.test(m[0].slice(0, -x.length)) &&
            /^[A-Z_][A-Z_0-9]*=/.test(x)
          ) {
            add('likely', 'Empty shell assignment', 'rule', 'Empty shell assignment')
            continue
          }
          if (matched.has(x) || /^(?:process\.env|os\.environ|https?:|[A-Z_]+$|[0-9.]+$)/.test(x))
            continue
          if (
            /^(?:true|false|undefined|null|process\.|os\.|self\.|config\.|window\.|settings\.)/i.test(
              x,
            )
          )
            continue
          const sample = example.test(x) || /^phc_/.test(x)
          const strong = x.length >= 20 && new Set(x).size >= 12 && /\d/.test(x) && /[a-z]/i.test(x)
          candidate(
            sample ? 'likely' : strong ? 'high' : 'review',
            sample ? 'Example or public identifier' : label,
            x,
            field,
          )
        }
      for (const m of text.matchAll(email)) {
        const address = m[0]
        const known =
          /no-?reply|@(?:[\w.-]+\.)?(?:example\.\w+|test\.com|localhost|invalid|example|test|local)$/i.test(
            address,
          )
        candidate(
          known ? 'likely' : 'review',
          known ? 'No-reply or example email' : 'Email address',
          address,
          field,
        )
      }
    }
  }
  // Only downgrade a generic flag when *all* its markers have a known low-risk context.
  const markers = [...saved.matchAll(/\[redacted\]/gi)]
  const contexts = new Set(
    markers.map((m) => {
      const prefix = saved.slice(Math.max(0, m.index - 108), m.index)
      return utility.test(prefix)
        ? 'Utility options'
        : tokenCount.test(prefix)
          ? 'Token counters'
          : 'Other'
    }),
  )
  if (
    !groups.size &&
    contexts.size &&
    !contexts.has('Other') &&
    entry.reasons.every((r) => r === 'credential pattern')
  ) {
    for (const label of contexts) add('likely', label, 'rule', label)
  }
  const incomplete = entry.fields.some((f) => !(f in originals))
  // Code, diagnostics and prompts can quote a marker verbatim. Only
  // discount it when every copy is accounted for in the same original field.
  const strong = entry.reasons.filter((r) =>
    /^(?:jwt|private-key|[\w-]+-(?:token|key|key-id))$/.test(r),
  )
  const literalMarkers =
    !incomplete &&
    strong.length > 0 &&
    !matched.size &&
    strong.every((reason) => {
      const marker = '[redacted:' + reason + ']'
      let copies = 0
      for (const field of entry.fields) {
        const count = (value) =>
          [...strings(value)].reduce((n, s) => n + s.split(marker).length - 1, 0)
        const n = count(stored[field])
        if (n > count(originals[field])) return false
        copies += n
      }
      return copies > 0
    })
  if (literalMarkers && !groups.size && entry.reasons.every((reason) => strong.includes(reason)))
    add('likely', 'Quoted redaction marker', 'rule', 'Quoted redaction marker')
  const missingStrong = strong.length > 0 && !matched.size && !literalMarkers
  const personal = entry.reasons.some((r) => ['payment', 'ssn', 'phone'].includes(r))
  if (!groups.size || overflow || incomplete || missingStrong || personal) {
    const [level, label] = overflow
      ? ['review', 'Additional matches']
      : missingStrong
        ? ['high', 'Credential pattern · original unresolved']
        : markerReason(entry.reasons)
    // A tool pair can share a precaution. Never equate unknown values across sessions.
    const call = stored.tool_use_id
    add(
      level,
      label,
      call ? 'call' : 'event',
      JSON.stringify([entry.session, call || entry.id, label]),
    )
  }
  return [...groups.values()]
}

export const decisions = ['open', 'reviewed', 'confirmed', 'dismissed', 'remediated']

// Separate operator state, outside the event database. Only an explicit decision writes it.
export function reviewIndex(path) {
  const state = existsSync(path)
    ? JSON.parse(readFileSync(path, 'utf8'))
    : { secret: randomBytes(32).toString('hex'), states: {} }
  const opaque = new Map()
  let cache
  const invalidate = () => {
    cache = undefined
  }
  function classify(entry, payload, values = {}) {
    entry.signals = analyze(entry, payload, values, state.secret)
    invalidate()
  }
  function summary(items) {
    if (cache) return cache
    const groups = new Map()
    for (const e of items.values())
      for (const signal of e.signals) {
        const { key, level, label, kind } = signal
        if (!opaque.has(key)) opaque.set(key, randomUUID())
        let g = groups.get(key)
        if (!g) {
          g = { id: opaque.get(key), level, label, kind, lastId: e.id, count: 0 }
          groups.set(key, g)
        }
        g.count++
        if (rank[level] > rank[g.level]) Object.assign(g, { level, label })
        g.lastId = Math.max(e.id, g.lastId)
      }
    const byId = new Map()
    let urgent = 0
    for (const [key, g] of groups) {
      const prior = state.states[key]
      g.status = prior?.lastId === g.lastId ? prior.status : 'open'
      g.reopened = !!prior && g.status === 'open'
      if (g.level === 'high' && g.status === 'open') urgent++
      byId.set(g.id, key)
    }
    cache = { groups, byId, urgent }
    return cache
  }
  function list(items) {
    const { groups } = summary(items)
    return {
      findings: [...groups.values()],
      entries: [...items.values()].map(({ signals, ...entry }) => ({
        ...entry,
        signals: signals.map(({ key, storage, via }) => ({ id: groups.get(key).id, storage, via })),
      })),
    }
  }
  function decide(items, id, status, lastId) {
    const { byId, groups } = summary(items)
    const key = byId.get(id)
    if (!key || !decisions.includes(status) || groups.get(key).lastId !== lastId) return false
    const next = { ...state.states }
    if (status === 'open') delete next[key]
    else next[key] = { status, lastId }
    const tmp = path + '.' + randomUUID()
    writeFileSync(tmp, JSON.stringify({ secret: state.secret, states: next }), {
      flag: 'wx',
      mode: 0o600,
    })
    renameSync(tmp, path)
    state.states = next
    invalidate()
    return true
  }
  // Return offsets only for a selected finding inside the existing original-detail response.
  function ranges(entry, stored, originals, id) {
    let literal
    analyze(entry, stored, originals, state.secret, (key, value) => {
      if (opaque.get(key) === id) literal = value
    })
    if (!literal) return {}
    const positions = {}
    for (const field of entry.fields) {
      const value = originals[field]
      if (value == null) continue
      const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
      const term = typeof value === 'string' ? literal : JSON.stringify(literal).slice(1, -1)
      const spans = []
      for (
        let i = text.indexOf(term);
        i >= 0 && spans.length < 100;
        i = text.indexOf(term, i + term.length)
      )
        spans.push([i, i + term.length])
      if (spans.length) positions[field] = spans
    }
    return positions
  }
  return { classify, summary, list, decide, ranges }
}
