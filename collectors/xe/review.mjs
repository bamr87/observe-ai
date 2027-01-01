// Executed in /app/server. No HTTP listener, durable originals or arbitrary file reads.
import { reviewIndex } from '../collectors/xe/review-findings.mjs'
import Database from 'better-sqlite3'
import { createInterface } from 'node:readline'
import { createServer } from 'node:net'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { unlinkSync } from 'node:fs'

process.umask(0o077)
const socket = '/dev/shm/observe-review.sock'
// Resuming after an XE deployment can shorten the window, never extend it.
const limit = Date.now() + 12 * 3600000
const expires = Math.min(Number(process.env.OBSERVE_REVIEW_UNTIL || limit), limit)
if (!Number.isFinite(expires) || expires <= Date.now()) process.exit(0)
const db = new Database('/data/tenants/default/observe.db', { readonly: true })
const findings = reviewIndex('/data/tenants/default/review-decisions.json')
let revision = 0
const payloadById = db.prepare('SELECT payload FROM events WHERE id=?')
const rows = db.prepare(
  'SELECT e.id,e.session_id,e.agent_id,e.hook_name,e.timestamp,e.payload,a.agent_class,p.name AS project FROM events e JOIN agents a ON a.id=e.agent_id LEFT JOIN sessions s ON s.id=e.session_id LEFT JOIN projects p ON p.id=s.project_id WHERE e.id>? ORDER BY e.id',
)
const index = new Map(),
  items = new Map(),
  originals = new Map(),
  pending = new Set()
const names = new Set([
  'input',
  'result',
  'error',
  'context',
  'command_output',
  'command_text',
  'command_stderr',
  'command_cwd',
  'exec_script',
  'message',
  'prompt',
  'last_assistant_message',
  'tool_input',
  'tool_response',
  'user_message',
  'assistant_response',
  'response_text',
  'usage',
  'model',
])
const blocked =
  /"(?:encrypted_content|internal_chat_message_metadata_passthrough|reasoning_content)"\s*:|"(?:type|role)"\s*:\s*"(?:reasoning|system|developer|thinking|session_meta|turn_context)"|<system-reminder>|<private_reasoning>|\u0000/i
const unavailable =
  /^\[(?:redacted(?::[^\]]*)?|sensitive or binary content omitted|output omitted for sensitive command|withheld)\]$/i
function key(sid, agent, hook, ts, p) {
  // Codex rewrites offsets on compaction. A stable tool call ID plus
  // timestamp, lane and hook identify the same operation across rewrites.
  const ref =
    p.record_offset != null && (p.tool_use_id || hook === 'Stop')
      ? 'codex'
      : (p.record_offset ?? p.source_id)
  if (ref == null) return null
  return JSON.stringify([sid, agent, hook, ts, String(ref), p.tool_use_id ?? ''])
}
let last = 0
function update() {
  for (const r of rows.iterate(last)) {
    last = r.id
    if (!r.payload.includes('"masked_fields"')) continue
    const p = JSON.parse(r.payload)
    if (!Array.isArray(p.masked_fields)) continue
    const fields = p.masked_fields.filter((f) => names.has(f))
    const ref = key(r.session_id, r.agent_id, r.hook_name, r.timestamp, p)
    const entry = {
      id: r.id,
      session: r.session_id,
      provider: r.agent_class ?? 'Unknown',
      project: r.project || 'Unassigned',
      tool: typeof p.tool_name === 'string' ? p.tool_name.slice(0, 120) : '',
      exportedAt: null,
      hook: r.hook_name,
      at: r.timestamp,
      fields,
      reasons: [
        ...new Set(
          [...r.payload.matchAll(/\[redacted(?::([a-z -]{1,40}))?\]/gi)].map(
            (m) => m[1] || 'credential pattern',
          ),
        ),
      ],
      found: [],
    }
    if (!entry.reasons.length) entry.reasons.push('collector precaution')
    findings.classify(entry, p)
    items.set(r.id, entry)
    revision++
    if (ref) {
      if (!index.has(ref)) index.set(ref, [])
      index.get(ref).push(entry)
    }
  }
}
function collect(e) {
  const p = e.payload
  let item = index.get(key(e.sessionId, e.agentId, e.hookName, e.timestamp, p))
  if (!item && e.agentClass === 'codex' && e.hookName === 'PostToolUse') {
    item = index.get(key(e.sessionId, e.agentId, 'PostToolUseFailure', e.timestamp, p))
  }
  for (const entry of item ?? []) save(entry, e)
}
function save(item, e) {
  const p = e.payload
  if (item.provider !== e.agentClass || (originals.has(item.id) && !pending.has(item.id))) return
  const values = originals.has(item.id) ? JSON.parse(inflateRawSync(originals.get(item.id))) : {}
  for (const field of item.fields) {
    const value = p[field]
    if (value == null) continue
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    if (e.incoming && /\[(redacted|output omitted|sensitive or binary content omitted)/i.test(text))
      continue
    if (blocked.test(text) || unavailable.test(text)) {
      if (!item.reasons.includes('non-text or excluded private block'))
        item.reasons.push('non-text or excluded private block')
      continue
    }
    values[field] = value
  }
  if (!Object.keys(values).length) return
  if (values.prompt || values.last_assistant_message) {
    if (p.message && !blocked.test(p.message)) values.message = p.message
  }
  const row = payloadById.get(item.id)
  if (!row) return
  findings.classify(item, JSON.parse(row.payload), values)
  revision++
  originals.set(item.id, deflateRawSync(JSON.stringify(values), { level: 1 }))
  item.found = Object.keys(values)
  if (e.incoming) pending.add(item.id)
  else pending.delete(item.id)
}
function sync() {
  update()
  const missing = [...items.values()].filter((r) => !originals.has(r.id) || pending.has(r.id))
  process.stdout.write(
    JSON.stringify({
      total: items.size,
      matched: originals.size,
      sessions: [...new Set(missing.map((r) => r.session))],
      cloud: [
        ...new Set(
          missing
            .filter((r) => r.provider === 'grok-bot' && r.session.startsWith('bc-'))
            .map((r) => r.session),
        ),
      ],
    }) + '\n',
  )
}
function stop() {
  server.close()
  process.exit(0)
}
const server = createServer((connection) => {
  connection.setTimeout(10000, () => connection.destroy())
  connection.on('error', () => connection.destroy())
  const reader = createInterface({ input: connection })
  reader.once('line', (data) => {
    let request
    try {
      request = JSON.parse(data)
    } catch {
      connection.destroy()
      return
    }
    if (request.incoming) {
      update()
      const entry = items.get(request.id)
      if (entry)
        save(entry, { agentClass: entry.provider, payload: request.incoming, incoming: true })
      connection.end('{}')
      return
    }
    if (request.decision) {
      const { id, status, lastId } = request.decision
      try {
        const ok = findings.decide(items, id, status, lastId)
        if (ok) revision++
        connection.end(JSON.stringify({ ok }))
      } catch {
        connection.end(JSON.stringify({ ok: false }))
      }
      return
    }
    if (request.download) {
      const at = Date.now()
      for (const id of request.download) {
        const e = items.get(id)
        if (e) e.exportedAt = at
      }
      revision++
      connection.end(JSON.stringify({ ok: true }))
      return
    }
    if (request.end) {
      connection.end('{}', stop)
      return
    }
    const { urgent, groups } = findings.summary(items)
    const result = {
      urgent,
      groupCount: groups.size,
      revision,
      expires,
      total: items.size,
      matched: originals.size,
      version: 2 * items.size + originals.size - pending.size,
      last,
    }
    if (request.session || request.id) {
      const matches = {}
      for (const r of items.values()) {
        if (request.session ? request.session !== r.session : request.id !== r.id) continue
        const raw = originals.get(r.id)
        const values = raw ? JSON.parse(inflateRawSync(raw)) : {}
        const row = request.id && request.finding && raw ? payloadById.get(r.id) : null
        matches[r.id] = {
          fields: r.fields,
          reasons: r.reasons,
          at: r.at,
          values,
          ranges: row
            ? findings.ranges(r, JSON.parse(row.payload), values, request.finding)
            : undefined,
        }
      }
      result.matches = matches
    } else if (request.list) {
      Object.assign(result, findings.list(items))
    }
    connection.end(JSON.stringify(result))
  })
})
server.listen(socket)
process.on('exit', () => {
  if (server.listening) unlinkSync(socket)
})
process.on('SIGTERM', stop)
setTimeout(stop, expires - Date.now())
const input = createInterface({ input: process.stdin })
input.on('line', (line) => {
  const e = JSON.parse(line)
  if (e.payload) collect(e)
  else sync()
})
input.on('close', stop)
