// A session's hook events folded into what it did and what state it is in.
//
// Events go in one at a time, in order. What stays is numbers and clipped text,
// never a payload, so a session of any length can be read in pages. A fold can
// also be kept and given only the events that came since.
//
// Three rules are there because the plain reading of the hooks is wrong:
//
// - A notice that an agent is idle, or that something connected, is not an ask.
// - An ask ends when its own tool or its own agent goes on, not when another
//   agent of the session does.
// - A tool call whose turn ended, or whose session has been quiet for an hour,
//   has lost its outcome. It is not running.

import { createHash } from 'node:crypto'
import { LAUNCHERS, Launches, Refs } from './links'
import type { Session } from './session'
import { ACTION_CLIP, actionOf, causeOf, given, isObject, line, outcome, ownWords } from './text'
import { asText, says, UNKNOWN_CAUSE, type Json } from './text'
import { HOUR, type Cells } from './when'

/** An ask older than this is not waiting for anyone now. */
export const LONG_IDLE = 12 * HOUR
/** A call still open in a session this quiet lost its outcome. */
const ORPHAN_AFTER = HOUR
const WORKING_QUIET = 120_000
const IDLE_AFTER = 300_000
/** Rows of a session's details: prompts, failures, compactions. */
export const MAX_ROWS = 200
/**
 * How many ids, names or open calls one session may make us remember. Far more
 * than any real session has. Whoever sends events chooses these.
 */
const MAX_TRACKED = 10_000

/** The hooks a timeline shows, and the word for each. */
const SHOWN: ReadonlyMap<string, string> = new Map([
  ['UserPromptSubmit', 'prompt'],
  ['PreToolUse', 'tool'],
  ['PermissionRequest', 'permission'],
  ['PermissionDenied', 'denied'],
  ['Notification', 'notification'],
  ['Elicitation', 'question'],
  ['SubagentStart', 'subagent'],
  ['SubagentStop', 'subagent done'],
  ['Stop', 'stop'],
  ['StopFailure', 'stop failed'],
  ['SessionStart', 'session start'],
  ['SessionEnd', 'session end'],
  ['PreCompact', 'compact'],
  ['TaskCreated', 'task'],
])
const TURN_ENDS = new Set(['Stop', 'StopFailure', 'SessionStart', 'SessionEnd'])
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
/** git's own "[branch abc1234] subject". */
const COMMIT = /^\[[^\]\n]+ ([0-9a-f]{7,40})\] /gm

const IDLE_NOTICE = /\bwaiting for your (next prompt|input)\b/i
const INFO_NOTICE = /\b(re|dis)?connected\.?$|^background task (completed|finished)\b/i

type Notice = 'ask' | 'idle' | 'info'

/** What a waiting hook means. A notice we do not know still counts as an ask. */
export function noticeOf(hook: string, payload: Json): Notice {
  if (hook !== 'Notification') return 'ask'
  const kind = payload.notification_type || payload.notificationType
  const message = line(payload.message)
  if (kind === 'idle_prompt' || IDLE_NOTICE.test(message)) return 'idle'
  if (kind === 'task_complete' || kind === 'auth_success' || INFO_NOTICE.test(message)) {
    return 'info'
  }
  return 'ask'
}
const WAITING = new Set(['Notification', 'PermissionRequest', 'Elicitation'])

/** What one shown event says. */
function saidIn(hook: string, p: Json): string {
  switch (hook) {
    case 'UserPromptSubmit':
      return line(p.prompt)
    case 'PreToolUse':
    case 'PermissionRequest':
    case 'PermissionDenied':
      return given(p.tool_input)
    case 'Notification':
    case 'Elicitation':
      return line(p.message)
    case 'SubagentStart':
    case 'SubagentStop':
      return line(says(p.agent_type) ? p.agent_type : p.description)
    case 'Stop':
    case 'StopFailure':
      return line(says(p.last_assistant_message) ? p.last_assistant_message : p.error)
    case 'SessionStart':
      return line([p.source, p.model].filter((v) => typeof v === 'string').join(' · '))
    case 'SessionEnd':
      return line(p.reason)
    default:
      return ''
  }
}

/** The "now" line of a card: the tool and its key argument, or what an event said. */
export function doingIn(hook: string, tool: string, p: Json): string {
  const what = tool ? actionOf(p, hook !== 'PermissionRequest') : line(saidIn(hook, p), ACTION_CLIP)
  const head = tool || SHOWN.get(hook) || ''
  return what ? `${head}: ${what}` : head
}

/** A permission request has no tool_use_id: its answer is matched by tool and input. */
function askKey(p: Json): string {
  const sorted = JSON.stringify([p.tool_name ?? '', p.tool_input ?? null], (_key, value) =>
    isObject(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  )
  return createHash('sha1').update(sorted).digest('base64')
}

export interface FoldEvent {
  id: number
  timestamp: number
  agent: string
  hook: string
  payload: Json
}

/** One event as a timeline shows it. */
export interface Row {
  id: number
  hook: string
  event: string
  tool: string
  what: string
  status: '' | 'running' | 'ok' | 'failed' | 'orphaned'
  result: string
  seconds: number | null
  agent: string
  at: number
  /** What the call set out to do, in its own words when it had some. */
  action: string
  cause: string
}

type MarkState = 'working' | 'waiting' | 'idle' | 'ended'
/** From this time on, the session was in this state. */
export type Mark = [at: number, state: MarkState]

interface OwnEvents {
  first: number
  stopped: number | null
  toolCalls: number
  failures: number
  said: string
  model: string
}
interface Counts {
  tool_calls: number
  failures: number
  denials: number
}
export interface Loss {
  tool: string
  kind: 'failure' | 'denial'
  cause: string
  count: number
  last: number
}
interface Compaction {
  id: number
  agent: string
  trigger: string
  started: number | null
  done: number | null
}

export interface FoldOptions {
  /** Which rows a caller will show. They keep their text; the others keep none. */
  rows?: (event: FoldEvent) => boolean
  /** Also collect what a session's page shows: prompts, failures, links, launches. */
  details?: boolean
}

export class Fold {
  events = 0
  hooks = new Map<string, number>()
  tools = 0
  prompts = 0
  failures = 0
  denials = 0
  lastEvent = ''
  newest = 0
  /** The last event that was more than a notice. */
  active = 0
  model = ''
  firstPrompt = ''
  byTool = new Map<string, Counts>()
  byAgent = new Map<string, OwnEvents>()
  lost = new Map<string, Loss>()
  durations: Array<[tool: string, ms: number]> = []
  /** When each prompt and tool call came, for the activity lanes. */
  steps: number[] = []
  marks: Mark[] = []
  files = new Set<string>()
  commits = new Set<string>()
  compactions: Compaction[] = []
  compacted = 0
  rows: Row[] = []
  promptRows: Array<{ id: number; what: string }> = []
  failureRows: Array<{ order: number; row: Row }> = []
  refs = new Refs(MAX_TRACKED)
  launches = new Launches(MAX_TRACKED)

  private calls = new Map<string, { row: Row; order: number }>()
  /** Calls dropped from `calls` because there were too many. */
  private forgotten = 0
  /** The agents that did something. Claude Code's own leave only a stop. */
  private agents = new Set<string>()
  private ask: { agent: string; at: number; asking: string; key: string | null } | null = null
  /** The main agent's turn. Its subagents may still run. */
  private turnOver = false
  private mainSeen = false
  private lastSaid: { hook: string; tool: string; payload: Json } | string = ''

  constructor(
    private sessionId: string,
    private options: FoldOptions = {},
  ) {}

  get askedAt(): number {
    return this.ask?.at ?? 0
  }
  get asking(): string {
    return this.ask?.asking ?? ''
  }
  /** A bridge may never use the session's id as an agent id: then one of these is the main agent. */
  get subagents(): number {
    return this.mainSeen ? this.agents.size : Math.max(0, this.agents.size - 1)
  }

  /** The last thing it did or said. Reading it lets go of the payload it came from. */
  get doing(): string {
    if (typeof this.lastSaid !== 'string') {
      const { hook, tool, payload } = this.lastSaid
      this.lastSaid = doingIn(hook, tool, payload)
    }
    return this.lastSaid
  }

  /** Calls without an outcome: still running, or lost. */
  open(session: Pick<Session, 'stoppedAt'>, now: number): { running: number; orphaned: number } {
    let running = 0
    for (const { row } of this.calls.values()) if (row.status === 'running') running++
    let orphaned = this.calls.size - running + this.forgotten
    if (session.stoppedAt || now - this.active > ORPHAN_AFTER) {
      orphaned += running
      running = 0
    }
    return { running, orphaned }
  }

  push(e: FoldEvent): void {
    const { hook, agent, timestamp: at, payload: p } = e
    const tool = String(p.tool_name || '').slice(0, 200)
    this.events++
    const name = this.hooks.size < MAX_TRACKED || this.hooks.has(hook) ? hook || '?' : '?'
    this.hooks.set(name, (this.hooks.get(name) ?? 0) + 1)
    this.newest = Math.max(this.newest, at)
    this.noteAgent(e, tool)

    const notice = WAITING.has(hook) ? noticeOf(hook, p) : null
    if (notice !== 'idle' && notice !== 'info') this.active = Math.max(this.active, at)
    if (hook === 'PostToolUse' || hook === 'PostToolUseFailure') return this.settle(e, tool)

    if (hook === 'UserPromptSubmit' || hook === 'PreToolUse' || TURN_ENDS.has(hook)) {
      if (hook !== 'PreToolUse') this.orphan(hook === 'SessionEnd' ? null : agent)
      if (!agent || agent === this.sessionId) this.turnOver = TURN_ENDS.has(hook)
      if (!this.ask || this.ask.agent === agent || hook === 'SessionEnd') {
        this.ask = null
        this.lastEvent = hook
        this.mark(at, hook === 'SessionEnd' ? 'ended' : TURN_ENDS.has(hook) ? 'idle' : 'working')
      }
    } else if (notice === 'ask') {
      this.ask ??= {
        agent,
        at,
        asking: doingIn(hook, tool, p),
        key: hook === 'PermissionRequest' ? askKey(p) : null,
      }
      this.lastEvent = hook
      this.mark(at, 'waiting')
    } else if (!this.ask && (notice === 'idle' || (hook === 'SubagentStop' && this.turnOver))) {
      this.lastEvent = 'Idle'
      this.mark(at, 'idle')
    }
    if (hook === 'PermissionDenied') {
      this.denials++
      this.tally(tool, 'denials')
      this.lose(tool, 'denial', causeOf(p.reason), at)
      if (this.ask && this.ask.key === askKey(p)) {
        this.ask = null // answered too, with a no
        this.lastEvent = hook
        this.mark(at, 'working')
      }
    }
    if (hook === 'PreCompact' || hook === 'PostCompact') this.compact(e)
    const event = SHOWN.get(hook)
    if (event) this.show(e, event, tool, notice)
  }

  private noteAgent({ agent, hook, timestamp: at, payload: p }: FoldEvent, tool: string): void {
    if (LAUNCHERS.has(tool)) {
      const said = p.tool_response
      if (isObject(said) && says(said.agentId)) this.meet(String(said.agentId))
      if (this.options.details) this.launches.push(p, agent)
    }
    if (!agent || agent === this.sessionId) {
      this.mainSeen = true
      if (typeof p.model === 'string') this.model = p.model.slice(0, 200)
      return
    }
    if (hook !== 'SubagentStop') this.meet(agent)
    let seen = this.byAgent.get(agent)
    if (!seen) {
      if (this.byAgent.size >= MAX_TRACKED) return
      seen = { first: at, stopped: null, toolCalls: 0, failures: 0, said: '', model: '' }
      this.byAgent.set(agent, seen)
    }
    if (hook === 'PreToolUse') seen.toolCalls++
    else if (hook === 'PostToolUseFailure') seen.failures++
    else if (hook === 'SubagentStop') {
      seen.stopped = at
      if (says(p.last_assistant_message)) seen.said = line(p.last_assistant_message)
      if (typeof p.model === 'string') seen.model = p.model.slice(0, 200)
    }
  }

  private meet(agent: string): void {
    if (this.agents.size < MAX_TRACKED) this.agents.add(agent.slice(0, 200))
  }

  /** A call came back. */
  private settle({ hook, agent, timestamp: at, payload: p }: FoldEvent, tool: string): void {
    const id = String(p.tool_use_id || '')
    const call = this.calls.get(id)
    this.calls.delete(id)
    const failed = hook === 'PostToolUseFailure'
    const cause = failed ? causeOf(p.error) : ''
    if (failed) {
      this.failures++
      this.tally(tool, 'failures')
      this.lose(tool, 'failure', cause, at)
    } else {
      this.noteChanges(p, tool)
      if (this.options.details) this.refs.push(p, this.events)
    }
    if (typeof p.duration_ms === 'number') this.durations.push([tool || '?', p.duration_ms])
    if (this.ask && (this.ask.key ? this.ask.key === askKey(p) : this.ask.agent === agent)) {
      this.ask = null // the person answered
      this.lastEvent = hook
    }
    if (!this.ask) this.mark(at, 'working')
    if (!call) return
    const { row, order } = call
    row.status = failed ? 'failed' : 'ok'
    row.seconds = Math.round((at - row.at) / 100) / 10
    if (this.shows(row)) row.result = failed ? line(p.error) : outcome(p.tool_response)
    if (failed && this.options.details) {
      this.failed(
        { ...row, result: line(p.error), cause: cause === UNKNOWN_CAUSE ? '' : cause },
        order,
      )
    }
  }

  /** The file an edit touched, and the commits a `git commit` printed. A quiet one prints none. */
  private noteChanges(p: Json, tool: string): void {
    const input = isObject(p.tool_input) ? p.tool_input : {}
    if (EDIT_TOOLS.has(tool)) {
      const path = input.file_path || input.notebook_path
      if (path && this.files.size < MAX_TRACKED) this.files.add(asText(path).slice(0, 4096))
    } else if (tool === 'Bash' && asText(input.command ?? '').includes('commit')) {
      const said = isObject(p.tool_response) ? p.tool_response.stdout : p.tool_response
      if (typeof said !== 'string') return
      for (const [, commit] of said.matchAll(COMMIT)) {
        if (this.commits.size < MAX_TRACKED) this.commits.add(commit)
      }
    }
  }

  private compact({ id, hook, agent, timestamp: at, payload: p }: FoldEvent): void {
    const begins = hook === 'PreCompact'
    let c = begins
      ? undefined
      : [...this.compactions].reverse().find((x) => x.agent === agent && !x.done)
    if (!c) {
      const trigger = line(says(p.trigger) ? p.trigger : p.source, 80)
      c = { id, agent, trigger, started: null, done: null }
      this.compactions.push(c)
      if (this.compactions.length > MAX_ROWS) this.compactions.shift()
    }
    c[begins ? 'started' : 'done'] = at
    if (!begins) this.compacted++
  }

  private show(e: FoldEvent, event: string, tool: string, notice: Notice | null): void {
    const { hook, payload: p, timestamp: at } = e
    const { details } = this.options
    if (hook !== 'Notification' || notice !== 'info') this.lastSaid = { hook, tool, payload: p }
    if (hook === 'UserPromptSubmit' || hook === 'PreToolUse') this.steps.push(at)
    if (hook === 'UserPromptSubmit') {
      this.prompts++
      this.firstPrompt ||= ownWords(p.prompt)
      if (details) {
        this.promptRows.push({ id: e.id, what: saidIn(hook, p) })
        if (this.promptRows.length > MAX_ROWS) this.promptRows.shift()
      }
    }
    const kept = this.options.rows?.(e) ?? false
    const called = hook === 'PreToolUse'
    const refused = hook === 'StopFailure' || hook === 'PermissionDenied'
    const written = kept || (!!details && (called || refused))
    const row: Row = {
      id: e.id,
      hook,
      event,
      tool,
      what: written ? saidIn(hook, p) : '',
      status: called ? 'running' : '',
      result: '',
      seconds: null,
      agent: e.agent,
      at,
      action: written && details ? actionOf(p) : '',
      cause: '',
    }
    if (kept) this.rows.push(row)
    if (details && refused) {
      const cause = causeOf(says(p.reason) ? p.reason : p.error)
      this.failed({ ...row, cause: cause === UNKNOWN_CAUSE ? '' : cause }, this.events)
    }
    if (!called) return
    this.tools++
    this.tally(tool, 'tool_calls')
    if (!p.tool_use_id) return
    this.calls.set(String(p.tool_use_id).slice(0, 200), { row, order: this.events })
    if (this.calls.size > MAX_TRACKED) {
      this.calls.delete(this.calls.keys().next().value!)
      this.forgotten++
    }
  }

  private shows = (row: Row) => this.rows.includes(row)

  /** In the order the calls were made, though the outcomes come back in another. */
  private failed(row: Row, order: number): void {
    const rows = this.failureRows
    rows.push({ order, row })
    for (let i = rows.length - 1; i > 0 && rows[i - 1].order > rows[i].order; i--) {
      ;[rows[i - 1], rows[i]] = [rows[i], rows[i - 1]]
    }
    if (rows.length > MAX_ROWS) rows.shift()
  }

  private tally(tool: string, what: keyof Counts): void {
    const name = this.byTool.size < MAX_TRACKED || this.byTool.has(tool) ? tool || '?' : '?'
    const counts = this.byTool.get(name) ?? { tool_calls: 0, failures: 0, denials: 0 }
    counts[what]++
    this.byTool.set(name, counts)
  }

  private lose(tool: string, kind: Loss['kind'], cause: string, at: number): void {
    const key = `${kind}\n${tool}\n${cause}`
    const seen = this.lost.get(key)
    if (seen) {
      seen.count++
      seen.last = at
    } else if (this.lost.size < MAX_TRACKED) {
      this.lost.set(key, { tool: tool || '?', kind, cause, count: 1, last: at })
    }
  }

  /** An agent's turn ended, or the whole session did (null). A late outcome still finds its call. */
  private orphan(agent: string | null): void {
    for (const { row } of this.calls.values()) {
      if (row.status === 'running' && (agent === null || row.agent === agent)) {
        row.status = 'orphaned'
      }
    }
  }

  private mark(at: number, state: MarkState): void {
    const { marks } = this
    const [a, b] = marks.slice(-2)
    // Of three in a row the middle one says nothing, unless the gaps matter:
    // see split(), where a long silence is not work.
    if (b?.[1] === state && a?.[1] === state && at - a[0] <= ORPHAN_AFTER) marks.pop()
    marks.push([at, state])
  }
}

export type State = 'needs_you' | 'working' | 'waiting' | 'idle' | 'ended'
export const STATES: readonly State[] = ['needs_you', 'working', 'waiting', 'idle', 'ended']

type Times = Pick<Session, 'stoppedAt' | 'lastActivity'>

export function stateOf(session: Times, fold: Fold, now: number): State {
  if (session.stoppedAt || fold.lastEvent === 'SessionEnd') return 'ended'
  if (fold.askedAt) return now - fold.askedAt <= LONG_IDLE ? 'needs_you' : 'idle'
  // Notices keep moving lastActivity, so quiet is measured from the last real event.
  const quiet = now - (fold.active || (fold.newest ? 0 : session.lastActivity))
  const resting = ['Stop', 'StopFailure', 'Idle'].includes(fold.lastEvent)
  if (fold.open(session, now).running || (quiet < WORKING_QUIET && !resting)) return 'working'
  return quiet < IDLE_AFTER ? 'waiting' : 'idle'
}

/** When the state began: the open ask, the end, or the first event of the last unbroken run. */
export function stateSince(
  state: State,
  session: Times,
  fold: Pick<Fold, 'marks' | 'active' | 'askedAt'>,
): number | null {
  if (state === 'ended') {
    return session.stoppedAt || fold.active || session.lastActivity || null
  }
  if (fold.askedAt) return fold.askedAt
  const want = state === 'working' ? 'working' : 'idle'
  let since = 0
  for (let i = fold.marks.length - 1; i >= 0 && fold.marks[i][1] === want; i--) {
    since = fold.marks[i][0]
  }
  return since || fold.active || session.lastActivity || null
}

export interface Lane {
  steps: number[]
  /** The cells in which an ask was open. */
  asked: number[]
}

/** One session on the cells: its prompts and tool calls in each, and where it waited. */
export function laneOf(fold: Pick<Fold, 'steps' | 'marks'>, cells: Cells, now: number): Lane {
  const cell = (ms: number) => Math.floor((ms - cells.start_ms) / (cells.bucket_s * 1000))
  const steps = new Array<number>(cells.buckets).fill(0)
  for (const ms of fold.steps) {
    const i = cell(ms)
    if (i >= 0 && i < steps.length) steps[i]++
  }
  const asked = new Set<number>()
  fold.marks.forEach(([ms, state], i) => {
    if (state !== 'waiting') return
    const end = fold.marks[i + 1]?.[0] ?? Math.min(now, ms + LONG_IDLE)
    const last = Math.min(steps.length - 1, cell(end))
    for (let c = Math.max(0, cell(ms)); c <= last; c++) asked.add(c)
  })
  return { steps, asked: [...asked].sort((a, b) => a - b) }
}

/**
 * How long a session worked, waited on a person and was idle, and how long each
 * wait took, in milliseconds.
 *
 * A stretch runs to the next event and the last one to now, unless the session
 * ended or has been quiet for LONG_IDLE: then it stops at its last event.
 * "Working" for over an hour without any event is a lost outcome, so that is idle.
 */
export function split(session: Pick<Session, 'stoppedAt'>, fold: Fold, now: number) {
  const over = session.stoppedAt || now - fold.active > LONG_IDLE
  const end = over ? fold.active : now
  const spent = { working: 0, waiting: 0, idle: 0 }
  const waits: number[] = []
  // A repeated wait is one wait.
  const spans = fold.marks.filter(([, state], i) => {
    return state !== 'waiting' || fold.marks[i - 1]?.[1] !== 'waiting'
  })
  spans.forEach(([start, state], i) => {
    const ms = Math.max(0, (spans[i + 1]?.[0] ?? end) - start)
    if (state === 'waiting') waits.push(ms)
    if (state !== 'ended') spent[state === 'working' && ms > ORPHAN_AFTER ? 'idle' : state] += ms
  })
  return { spent, waits }
}
