#!/usr/bin/env node
// Forwards what the Grok Bot desktop app does on this machine.
//
// Its chats live on xAI's computers and it fires no hooks. What it leaves here
// is the list of approved local tool calls and a log of its connection. Each
// becomes one event. Runs on the machine itself: see observe-ai-grok-bot.service.
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { client, loadState, repeat, saveState, token } from './lib.mjs'

const MAX_TARGET = 4000
const MAX_READ = 1024 * 1024

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null // not there yet, or half written: the next round reads it again
  }
}

/** Events for approvals and log lines that `state` has not covered yet. */
export function collect(root, state, now = Date.now()) {
  const scope = readJson(join(root, 'settings.json'))?.activeAccountScope || 'unsigned'
  const sessionId = `grok-bot-${createHash('sha256').update(scope).digest('hex').slice(0, 24)}`
  const event = (hookName, timestamp, payload) => ({
    agentClass: 'grok-bot',
    agentId: sessionId,
    sessionId,
    hookName,
    timestamp,
    cwd: homedir(),
    payload: { hook_event_name: hookName, session_id: sessionId, ...payload },
    flags: { resolveProject: true },
    _meta: {
      session: { slug: 'grok-bot', startCwd: homedir() },
      agent: { name: 'Grok Bot', type: 'grok-bot' },
      project: { slug: 'grok-bot' },
    },
  })

  const events = []
  const approvals = readJson(join(root, 'local-tool-approvals.json'))?.approvals
  for (const item of Array.isArray(approvals) ? approvals : []) {
    if (typeof item?.id !== 'string' || typeof item.action !== 'string') continue
    if (state.posted.includes(item.id)) continue
    const target = typeof item.target === 'string' ? item.target.slice(0, MAX_TARGET) : ''
    const at = Number.isFinite(item.recordedAtMs) ? Math.trunc(item.recordedAtMs) : now
    const payload = { tool_name: item.action, tool_input: { target }, approval_id: item.id }
    events.push({
      event: event('PostToolUse', at, payload),
      done: () => state.posted.push(item.id),
    })
  }

  let fd
  try {
    fd = openSync(join(root, 'local-exec-daemon.log'), 'r')
  } catch {
    return events
  }
  try {
    const { size } = fstatSync(fd)
    const start = state.offset > size ? 0 : state.offset
    const buffer = Buffer.alloc(Math.min(size - start, MAX_READ))
    const text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, start))
    // Up to the last whole line. The rest is read when it is finished.
    let end = start
    for (let from = 0, nl; (nl = text.indexOf(10, from)) !== -1; from = nl + 1) {
      end = start + nl + 1
      const line = text.toString('utf8', from, nl)
      const message = / connected after /.test(line)
        ? 'local-exec connected'
        : / ended error | watch stream failed/.test(line)
          ? 'local-exec disconnected'
          : null
      const upTo = end
      if (message) {
        const payload = { message, offset: from + start }
        events.push({
          event: event('Notification', now, payload),
          done: () => (state.offset = upTo),
        })
      }
    }
    events.push({ event: null, done: () => (state.offset = end) })
  } finally {
    closeSync(fd)
  }
  return events
}

async function main() {
  const root = process.env.GROK_BOT_DIR || join(homedir(), '.grokbot')
  const statePath = process.env.GROK_BOT_STATE || join(homedir(), '.observe-ai', 'grok-bot.json')
  const bearer = token('OBSERVE_AI_TOKEN')
  const call = client()
  const state = loadState(statePath, { posted: [], offset: 0 })
  await repeat(async () => {
    const items = collect(root, state)
    if (!items.length) return
    try {
      for (const { event, done } of items) {
        if (event) await call('/api/events', { bearer, body: event })
        done()
      }
    } finally {
      state.posted = state.posted.slice(-20_000)
      saveState(statePath, state)
    }
  }, 2_000)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()
