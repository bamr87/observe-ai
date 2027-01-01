// The seven questions about a tenant's sessions, answered from its own store.
//
// The field names, units and rules are those the bamr87 hub's console has used
// on Agents Observe, so that a thin adapter there can pass the answers on.

import type { EventStore } from '../storage/types'
import type { TenantSettings } from '../platform/settings'
import { config } from '../config'
import { isId } from '../limits'
import { findTranscript, type NoTranscript } from '../services/session-transcript'
import { parseSessionTranscripts } from '../transcript-parser'
import {
  Fold,
  laneOf,
  LONG_IDLE,
  split,
  stateOf,
  stateSince,
  STATES,
  type FoldEvent,
  type State,
} from './fold'
import { lineage } from './links'
import { deskOf, foldSince, foldWhole, readEvents, Recent } from './runner'
import {
  agentClassOf,
  branchOf,
  hostNames,
  hostOf,
  linkOf,
  repoOf,
  runtimeOf,
  sessionOf,
  slugOf,
  titleOf,
  worktreeOf,
  type Session,
} from './session'
import {
  COST_LABEL,
  Days,
  delegationOf,
  digestOf,
  fanout,
  isRead,
  mainModel,
  NOTHING_KNOWN,
  percentile,
  promptCosts,
  promptModel,
  totalsOf,
  type Transcript,
} from './spend'
import { line, round } from './text'
import { BadQuery, cellsOf, HOUR, iso, MAX_WINDOW, parseSince, parseWindow } from './when'

export const MAX_SESSIONS = 100
export const MAX_EVENTS = 200
const MAX_COMMITS = 10
const FLOW_ROWS = 25
const CAUSE_ROWS = 12
/** Agents of one session in its tree. */
const MAX_AGENTS = 2000
const STALE_AFTER = 15 * 60_000

export const GROUP_BY = [
  'project',
  'host',
  'agent_class',
  'runtime',
  'tool',
  'model',
  'repo',
  'branch',
  'state',
] as const
export type GroupBy = (typeof GROUP_BY)[number]
export const INCLUDE = [
  'summary',
  'prompts',
  'tools',
  'failures',
  'subagents',
  'usage',
  'compactions',
  'links',
]

/** Whose data, under which settings, and as of when. */
export interface Scope {
  store: EventStore
  settings: TenantSettings
  now: number
}

/** False when the tenant stores no text: then none is shown, older text included. */
const textOn = ({ settings }: Scope) => settings.content !== 'metadata'

const oneOf = (name: string, value: string, all: readonly string[]) => {
  if (!all.includes(value)) throw new BadQuery(`${name} must be one of ${all.join(', ')}`)
}

function stamped<T extends object>(doc: T, newest: number, { now }: Scope) {
  return {
    available: true,
    ...doc,
    as_of: iso(now),
    newest_event_at: iso(newest),
    newest_event_age_s: newest ? Math.trunc((now - newest) / 1000) : null,
  }
}

const newestOf = (sessions: Session[]) => Math.max(0, ...sessions.map((s) => s.lastActivity))

async function headsOf(
  { store }: Scope,
  query: Parameters<EventStore['getSessionHeads']>[0],
): Promise<Session[]> {
  const sessions: Session[] = []
  for (const row of await store.getSessionHeads(query)) {
    sessions.push(sessionOf(row, await store.getAgentClasses(row.id)))
  }
  return sessions
}

const activeSessions = (scope: Scope, windowMs: number) =>
  headsOf(scope, { since: scope.now - windowMs, limit: MAX_SESSIONS })

/** A session by its id, or by a start of it that only one session of the last 30 days has. */
async function findSession(scope: Scope, asked: string): Promise<Session> {
  const id = asked.trim()
  if (!id || !isId(id)) throw new BadQuery('session must be the id of a session, or its start')
  const [exact] = await headsOf(scope, { id })
  if (exact) return exact
  const active = await scope.store.getSessionHeads({
    since: scope.now - MAX_WINDOW,
    limit: MAX_SESSIONS,
  })
  const matches = active.filter((s) => s.id.startsWith(id))
  if (!matches.length) throw new BadQuery(`no session matching ${id}`, 'NO_SESSION')
  if (matches.length > 1) {
    throw new BadQuery(`${matches.length} sessions start with ${id}; give more characters`)
  }
  return (await headsOf(scope, { id: matches[0].id }))[0]
}

const UNREAD: Record<NoTranscript, string> = {
  server_off: 'transcript stats disabled',
  tenant_off: 'transcript stats disabled',
  no_transcript: 'no transcript path for session',
  file_not_found: 'transcript file not found',
  file_too_large: 'transcript file is too large',
}
/** Prices change from day to day. */
const KEEP_DIGEST = HOUR
const digests = new Recent<{ as: string; at: number; transcript: Transcript }>(400)

/** What a session's transcript says it took. Parsed again only when the session went on. */
async function transcriptOf(scope: Scope, session: Session): Promise<Transcript> {
  const { store, settings, now } = scope
  const found = await findTranscript(store, settings, session.id)
  if (typeof found === 'string') return { reason: UNREAD[found] }
  // Subagents write files of their own, and each of their calls is an event too.
  const events = await store.countEvents(session.id)
  const as = [settings.content, found.path, found.size, found.mtimeMs, events].join(' ')
  const key = `${deskOf(store).id} ${session.id}`
  const known = digests.get(key)
  if (known?.as === as && now - known.at < KEEP_DIGEST) return known.transcript
  let transcript: Transcript
  try {
    const stats = await parseSessionTranscripts(session.id, store, found.path)
    transcript = digestOf(stats, settings.content)
  } catch (err) {
    // The detail names files on the server, so it goes to the log only.
    console.error('[insights] transcript could not be read:', err)
    return { reason: 'transcript could not be read' }
  }
  digests.set(key, { as, at: now, transcript })
  return transcript
}

const wholeSeconds = (ms: number) => Math.trunc(ms / 1000)

/** What a list says of a session, from its columns and its events. */
function rowOf(scope: Scope, session: Session, fold: Fold) {
  const { settings, now } = scope
  const text = textOn(scope)
  const state = stateOf(session, fold, now)
  const since = stateSince(state, session, fold)
  const { id, metadata, startedAt: started, lastActivity: last } = session
  return {
    id,
    id_short: id.slice(0, 8),
    slug: slugOf(session, text),
    title: titleOf(session, fold.firstPrompt, settings, text),
    project: session.projectSlug || session.projectName,
    repo: repoOf(session, settings),
    host: hostOf(session, settings),
    agent_class: agentClassOf(session),
    agent_classes: session.agentClasses,
    runtime: runtimeOf(session),
    cwd: session.cwd,
    work_context_id: metadata.work_context_id ?? session.projectSlug,
    parent_session_id: metadata.parent_session_id ?? null,
    branch: branchOf(metadata),
    worktree: worktreeOf(session.cwd),
    model: fold.model,
    permission_mode: String(metadata.permissionMode || metadata.permission_mode || ''),
    state,
    time_in_state_s: since ? Math.max(0, wholeSeconds(now - since)) : null,
    status: session.stoppedAt ? 'ended' : 'active',
    started_at: session.startedAt,
    last_activity: last,
    last_activity_age_s: last ? wholeSeconds(now - last) : null,
    duration_s: last && started && last >= started ? wholeSeconds(last - started) : null,
    prompts: fold.prompts,
    tool_calls: fold.tools,
    failures: fold.failures,
    denials: fold.denials,
    files_edited: fold.files.size || null, // null, not 0: a shell can edit without an edit tool
    commits: fold.commits.size ? [...fold.commits].slice(-MAX_COMMITS) : null,
    subagent_count: fold.subagents,
    compactions: fold.compacted,
    pending_notifications: fold.askedAt ? 1 : 0,
    doing: text ? fold.doing : fold.lastEvent,
    url: linkOf(session),
  }
}
type SessionFacts = ReturnType<typeof rowOf>

/** A row with its transcript's figures: null, never 0, when there is none to read. */
function withUsage<T extends SessionFacts>(row: T, transcript: Transcript) {
  if (!isRead(transcript)) {
    const { reason } = transcript
    return {
      ...row,
      usage_available: false,
      token_accounting_kind: 'unknown',
      tokens: null,
      cost_usd: null,
      usage_reason: reason,
    }
  }
  const { totals } = transcript
  return {
    ...row,
    usage_available: true,
    token_accounting_kind: totals.token_accounting_kind,
    tokens: totals.total_tokens,
    cost_usd: totals.cost_usd,
    input_tokens: totals.input_tokens,
    output_tokens: totals.output_tokens,
    cache_hit_rate: totals.cache_hit_rate,
    models: totals.models.map((m) => m.model).filter(Boolean),
    model: mainModel(transcript) || row.model,
    transcript_prompts: totals.user_prompts,
  }
}

export async function status(scope: Scope) {
  const { store, settings, now } = scope
  const { sessionCount, eventCount } = await store.getDbStats()
  const newest = newestOf(await headsOf(scope, { since: now - MAX_WINDOW, limit: 1 }))
  const doc = {
    ok: true,
    version: config.version,
    transcript_stats_enabled: config.transcriptStats.enabled && settings.transcripts,
    projects: (await store.getProjects()).length,
    sessions: sessionCount,
    events: eventCount,
    stale: newest > 0 && now - newest > STALE_AFTER,
  }
  return stamped(doc, newest, scope)
}

export interface SessionsQuery {
  window: string
  project: string
  host: string
  agentClass: string
  state: string
  limit: number
  timeline: boolean
}

export async function sessions(scope: Scope, q: SessionsQuery) {
  const { store, settings, now } = scope
  const windowMs = parseWindow(q.window)
  if (q.host) oneOf('host', q.host, hostNames(settings))
  const state = q.state.replaceAll(' ', '_')
  if (state) oneOf('state', state, STATES)
  const all = await activeSessions(scope, windowMs)
  const cells = cellsOf(q.window, windowMs, now)
  const rows = []
  for (const session of all) {
    const { projectSlug, projectName, projectId } = session
    if (q.project && ![projectSlug, projectName, String(projectId ?? '')].includes(q.project)) {
      continue
    }
    if (q.host && hostOf(session, settings) !== q.host) continue
    const classes = [agentClassOf(session), ...session.agentClasses]
    if (q.agentClass && !classes.includes(q.agentClass)) continue
    const fold = await foldWhole(store, session.id)
    const row = rowOf(scope, session, fold)
    if (state && row.state !== state) continue
    rows.push({ session, row: q.timeline ? { ...row, lane: laneOf(fold, cells, now) } : row })
  }
  rows.sort(
    (a, b) =>
      STATES.indexOf(a.row.state) - STATES.indexOf(b.row.state) ||
      b.row.last_activity - a.row.last_activity,
  )
  const shown = []
  for (const { session, row } of rows.slice(0, q.limit)) {
    shown.push(withUsage(row, await transcriptOf(scope, session)))
  }
  const doc = {
    window: q.window,
    count: shown.length,
    truncated: rows.length > q.limit,
    cost_label: COST_LABEL,
    sessions: shown,
    ...(q.timeline ? { timeline: cells } : {}),
  }
  return stamped(doc, newestOf(all), scope)
}

/**
 * The agents the store lists, each with its row of the transcript and what its
 * own events say. One that only the transcript knows, because it ran before the
 * hooks were installed, follows with stored: false.
 */
function agentRows(
  scope: Scope,
  sessionId: string,
  agents: any[],
  transcript: Transcript,
  fold: Fold,
) {
  const show = (value: unknown) => (textOn(scope) && line(value)) || null
  const stored = new Map(agents.map((a) => [String(a.id), a]))
  const spent = new Map((isRead(transcript) ? transcript.subagents : []).map((s) => [s.agentId, s]))
  const ids = new Set([...stored.keys(), ...spent.keys()])
  return [...ids].slice(0, MAX_AGENTS).map((id) => {
    const a = stored.get(id)
    const s = spent.get(id)
    const own = fold.byAgent.get(id)
    const spend = { ...(s?.spend ?? NOTHING_KNOWN) }
    if (own) {
      spend.tool_calls ??= own.toolCalls
      if (own.stopped) spend.duration_s ??= round((own.stopped - own.first) / 1000, 1)
    }
    return {
      id,
      main: id === sessionId,
      stored: stored.has(id),
      name: show(a?.name),
      description: show(a?.description) ?? show(s?.description),
      agent_type: line(a?.agent_type) || s?.type || null,
      agent_class: (a?.agent_class ?? null) as string | null,
      model: s?.model || own?.model || null,
      usage_available: !!s?.read,
      ...spend,
      started_at: own ? iso(own.first) : null,
      ended_at: own ? iso(own.stopped) : null,
      failures: own ? own.failures : null,
      last_message: show(own?.said),
    }
  })
}

export async function session(scope: Scope, q: { session: string; include: string }) {
  const wanted = new Set(q.include.split(',').map((part) => part.trim()))
  for (const part of wanted) if (part) oneOf('include', part, INCLUDE)
  const { store } = scope
  const text = textOn(scope)
  const found = await findSession(scope, q.session)
  const fold = await foldWhole(store, found.id)
  const transcript = await transcriptOf(scope, found)
  const shown = (value: string) => (text ? value : '')

  const doc: Record<string, unknown> = {
    session: withUsage(rowOf(scope, found, fold), transcript),
  }
  if (wanted.has('prompts')) {
    doc.prompts = fold.promptRows.map(({ id, what }) => ({ id, what: shown(what) }))
  }
  if (wanted.has('tools')) {
    doc.tools = Object.fromEntries(toolCalls(fold))
  }
  if (wanted.has('failures')) {
    doc.failures = fold.failureRows.map(({ row }) => ({
      id: row.id,
      hook: row.hook,
      tool: row.tool,
      what: shown(row.what),
      result: shown(row.result),
      status: row.status,
      action: shown(row.action),
      cause: shown(row.cause),
    }))
  }
  if (wanted.has('subagents')) {
    const agents = await store.getAgentsForSession(found.id)
    const delegation = delegationOf(transcript)
    let ownTools = fold.tools
    for (const agent of fold.byAgent.values()) ownTools -= agent.toolCalls
    doc.delegation = delegation
    doc.subagents = lineage(
      agentRows(scope, found.id, agents, transcript, fold),
      fold.launches.parents(isRead(transcript) ? transcript.subagents : []),
      {
        tool_calls: fold.tools,
        cost_usd: totalsOf(transcript).cost_usd,
        delegated_usd: delegation.cost_usd,
      },
      ownTools,
    )
  }
  if (wanted.has('usage')) {
    doc.usage = { ...totalsOf(transcript), ...promptCosts(transcript, text) }
  }
  if (wanted.has('compactions')) {
    doc.compactions = fold.compactions.map((c) => ({
      id: c.id,
      trigger: c.trigger,
      started_at: iso(c.started),
      finished_at: iso(c.done),
    }))
  }
  if (wanted.has('links')) doc.links = fold.refs.list()
  return stamped(doc, fold.newest || found.lastActivity, scope)
}

const toolCalls = (fold: Fold) =>
  [...fold.byTool].filter(([, n]) => n.tool_calls).map(([tool, n]) => [tool, n.tool_calls] as const)

export interface EventsQuery {
  session: string
  since: string
  hook: string
  search: string
  limit: number
  offset: number
}

/** A page of a session's timeline. A call on it has its outcome even when that came later. */
export async function events(scope: Scope, q: EventsQuery) {
  const { store, now } = scope
  const text = textOn(scope)
  const found = await findSession(scope, q.session)
  const since = parseSince(q.since, now)
  const term = q.search.toLowerCase()
  // Written as people see JSON, `"a": 1`. It is stored without the spaces.
  const packed = term.replaceAll('": ', '":').replaceAll(', "', ',"')
  let matched = 0
  const onPage = new Set<number>()
  const consider = (e: FoldEvent, stored: string) => {
    if (e.timestamp <= since.time || e.id <= since.id || (q.hook && e.hook !== q.hook)) return
    if (term) {
      const body = stored.toLowerCase()
      if (!body.includes(term) && !body.includes(packed)) return
    }
    if (matched >= q.offset && matched < q.offset + q.limit) onPage.add(e.id)
    matched++
  }
  const fold = new Fold(found.id, { rows: (e) => onPage.has(e.id) })
  await readEvents(store, found.id, {}, (e, stored) => {
    consider(e, stored)
    fold.push(e)
  })
  const quiet = fold.open(found, now).running === 0
  const rows = fold.rows.map((row) => {
    const status = row.status === 'running' && quiet ? 'orphaned' : row.status
    return {
      id: row.id,
      hook: row.hook,
      event: row.event,
      tool: row.tool,
      what: text || row.hook === 'SessionStart' ? row.what : '',
      status,
      result: text ? row.result : '',
      seconds: status === 'running' ? round(Math.max(0, now - row.at) / 1000, 1) : row.seconds,
      agent: row.agent,
      time: iso(row.at),
    }
  })
  const next = q.offset + q.limit
  const doc = {
    session: found.id,
    count: rows.length,
    matched,
    events: rows,
    limit: q.limit,
    offset: q.offset,
    how_to_narrow: 'narrow with hook, search, since, a smaller limit, or offset for the next page',
    ...(matched > next ? { next_offset: next } : {}),
  }
  return stamped(doc, fold.newest || found.lastActivity, scope)
}

/** A session as the waiting lists show it, aged from the ask itself when there is one. */
function askOf(scope: Scope, row: SessionFacts, fold: Fold) {
  return {
    id: row.id,
    id_short: row.id_short,
    title: row.title,
    project: row.project,
    repo: row.repo,
    branch: row.branch,
    host: row.host,
    state: row.state,
    message: textOn(scope) ? fold.asking || fold.doing : fold.lastEvent,
    waiting_s: fold.askedAt ? wholeSeconds(scope.now - fold.askedAt) : row.last_activity_age_s,
    last_event: fold.lastEvent,
    url: row.url,
  }
}
type Ask = ReturnType<typeof askOf>

/** Who waits on a person now, and whose flag says so though nothing is asked. */
async function asksOf(scope: Scope, active: Session[]) {
  const { store } = scope
  const pending = new Set<string>(
    (await store.getSessionsWithPendingNotifications(0)).map((n) => n.session_id),
  )
  const waiting: Ask[] = []
  const stale: Array<Ask & { reason: string }> = []
  for (const session of active) {
    const fold = await foldWhole(store, session.id)
    const row = rowOf(scope, session, fold)
    const ask = askOf(scope, row, fold)
    if (row.state === 'needs_you') waiting.push(ask)
    else if (fold.askedAt && row.state !== 'ended') {
      const hours = LONG_IDLE / HOUR
      const reason = `asked more than ${hours} h ago, and nothing has happened since`
      stale.push({ ...ask, reason })
    } else if (pending.has(session.id)) {
      const reason = 'pending notification flag is set, but the latest event asks for nothing'
      stale.push({ ...ask, reason })
    }
    pending.delete(session.id)
  }
  for (const id of [...pending].slice(0, MAX_SESSIONS)) {
    for (const session of await headsOf(scope, { id })) {
      const fold = await foldWhole(store, id)
      const ask = askOf(scope, rowOf(scope, session, fold), fold)
      stale.push({ ...ask, reason: 'pending notification older than the window' })
    }
  }
  waiting.sort((a, b) => (b.waiting_s ?? 0) - (a.waiting_s ?? 0))
  return { waiting, stale }
}

export async function waiting(scope: Scope, q: { window: string }) {
  const active = await activeSessions(scope, parseWindow(q.window))
  const asks = await asksOf(scope, active)
  const doc = {
    window: q.window,
    waiting: asks.waiting,
    stale_pending: asks.stale,
    count: asks.waiting.length,
    stale_count: asks.stale.length,
  }
  return stamped(doc, newestOf(active), scope)
}

/** The one group a session's counts go to, so that every column adds up to the total. */
function groupOf(
  { settings, now }: Scope,
  by: GroupBy,
  session: Session,
  fold: Fold,
  transcript: Transcript,
): string {
  const groups: Record<GroupBy, () => string> = {
    project: () => session.projectSlug || session.projectName,
    host: () => hostOf(session, settings),
    agent_class: () => agentClassOf(session),
    runtime: () => runtimeOf(session),
    tool: () => '',
    model: () => mainModel(transcript) || fold.model,
    repo: () => repoOf(session, settings),
    branch: () => branchOf(session.metadata),
    state: () => stateOf(session, fold, now),
  }
  return groups[by]() || '(none)'
}

const COUNTS = ['sessions', 'prompts', 'tool_calls', 'failures', 'denials'] as const
const SPENT = ['tokens', 'cost_usd', 'transcripts_read', 'transcripts_missing'] as const
type Column = (typeof COUNTS)[number] | (typeof SPENT)[number] | 'working' | 'events'
type Tally = Partial<Record<Column, number>>

const addTo = (tally: Tally, more: Tally) => {
  for (const [key, n] of Object.entries(more) as Array<[Column, number]>) {
    tally[key] = (tally[key] ?? 0) + n
  }
}
const addCounts = (totals: Map<string, number>, more: Iterable<readonly [string, number]>) => {
  for (const [key, n] of more) totals.set(key, (totals.get(key) ?? 0) + n)
}

/** What calls failed on or were refused for, over the sessions of a window. */
class Causes {
  private seen = new Map<
    string,
    {
      tool: string
      kind: string
      cause: string
      count: number
      in: Set<string>
      last: number
      session: Session
    }
  >()

  add(session: Session, fold: Fold, text: boolean): void {
    for (const lost of fold.lost.values()) {
      const cause = text ? lost.cause : ''
      const key = [lost.kind, lost.tool, cause].join('\n')
      let c = this.seen.get(key)
      if (!c) {
        const { tool, kind, last } = lost
        c = { tool, kind, cause, count: 0, in: new Set(), last, session }
        this.seen.set(key, c)
      }
      c.count += lost.count
      c.in.add(session.id)
      if (lost.last >= c.last) Object.assign(c, { last: lost.last, session })
    }
  }

  /** Most frequent first, each with the last session it happened in. */
  rows() {
    const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
    return [...this.seen.values()]
      .sort(
        (a, b) =>
          b.count - a.count ||
          b.in.size - a.in.size ||
          order(a.tool, b.tool) ||
          order(a.cause, b.cause),
      )
      .slice(0, CAUSE_ROWS)
      .map((c) => ({
        tool: c.tool,
        kind: c.kind,
        cause: c.cause,
        count: c.count,
        last_at: iso(c.last),
        last_session: c.session.id.slice(0, 8),
        url: linkOf(c.session),
        sessions: c.in.size,
      }))
  }
}

export interface SummaryQuery {
  window: string
  groupBy: string
  timeline: boolean
}

export async function summary(scope: Scope, q: SummaryQuery) {
  const { store, settings, now } = scope
  const windowMs = parseWindow(q.window)
  oneOf('group_by', q.groupBy, GROUP_BY)
  const by = q.groupBy as GroupBy
  const text = textOn(scope)
  const since = now - windowMs
  const active = await activeSessions(scope, windowMs)
  const cells = cellsOf(q.window, windowMs, now)
  let newest = newestOf(active)

  const total: Tally = {}
  const groups = new Map<string, Tally>()
  const group = (key: string): Tally => {
    let g = groups.get(key)
    if (!g) groups.set(key, (g = {}))
    return g
  }
  const hooks = new Map<string, number>()
  const byTool = new Map<string, { tool_calls: number; failures: number; denials: number }>()
  const causes = new Causes()
  const days = new Days()
  // A day's cost splits by prompt then, not by session.
  const byModel = by === 'model' || by === 'tool'
  const lanes = new Map<string, number[]>()
  const lengths = new Map<string, number[]>()
  const handed = []
  let unpriced = 0

  for (const session of active) {
    const fold = await foldSince(store, session.id, since)
    const transcript = await transcriptOf(scope, session)
    newest = Math.max(newest, fold.newest)
    addCounts(hooks, fold.hooks)
    for (const [tool, n] of fold.byTool) {
      const all = byTool.get(tool) ?? { tool_calls: 0, failures: 0, denials: 0 }
      all.tool_calls += n.tool_calls
      all.failures += n.failures
      all.denials += n.denials
      byTool.set(tool, all)
    }
    causes.add(session, fold, text)

    const read = isRead(transcript)
    if (read && transcript.totals.cost_usd === null) unpriced++
    const spent: Tally = read
      ? { tokens: transcript.totals.total_tokens, cost_usd: transcript.totals.cost_usd ?? 0 }
      : {}
    const row: Tally = {
      sessions: 1,
      prompts: fold.prompts,
      tool_calls: fold.tools,
      failures: fold.failures,
      denials: fold.denials,
      events: fold.events,
      transcripts_read: Number(read),
      transcripts_missing: Number(!read),
      working: Number(stateOf(session, fold, now) === 'working'),
    }
    addTo(total, row)
    addTo(total, spent)
    const key = groupOf(scope, by, session, fold, transcript)
    if (read) days.add(transcript.prompts, since, (p) => (byModel ? promptModel(p) : key))
    const part = delegationOf(transcript)
    if (part.subagents) {
      handed.push({
        session,
        ...part,
        subagents: part.subagents,
        whole: totalsOf(transcript).cost_usd,
      })
    }

    if (by === 'tool') {
      for (const [tool, n] of fold.byTool) addTo(group(tool), { sessions: 1, ...n })
      continue
    }
    addTo(group(key), row)
    if (session.startedAt && session.lastActivity >= session.startedAt) {
      const ran = (session.lastActivity - session.startedAt) / 1000
      lengths.set(key, [...(lengths.get(key) ?? []), ran])
    }
    const { steps } = laneOf(fold, cells, now)
    lanes.set(
      key,
      steps.map((n, i) => n + (lanes.get(key)?.[i] ?? 0)),
    )
    if (by === 'model' && read && transcript.totals.models.length) {
      // Each model gets what it spent, whichever one leads the session.
      for (const m of transcript.totals.models) {
        addTo(group(m.model || '(none)'), {
          tokens: m.input_tokens + m.output_tokens,
          cost_usd: m.cost_usd ?? 0,
        })
      }
    } else addTo(group(key), spent)
  }

  const columns: readonly Column[] =
    by === 'tool'
      ? ['sessions', 'tool_calls', 'failures', 'denials']
      : [...COUNTS, 'working', 'events', ...SPENT]
  const figures = (tally: Tally, of: readonly Column[]) =>
    Object.fromEntries(of.map((c) => [c, round(tally[c] ?? 0, 2)]))
  const rows = [...groups].map(([key, tally]): [string, object] => {
    const ran = lengths.get(key)
    return [
      key,
      {
        ...figures(tally, columns),
        ...(ran ? { median_duration_s: percentile(ran, 0.5) } : {}),
        ...(q.timeline && lanes.has(key) ? { steps: lanes.get(key) } : {}),
      },
    ]
  })
  const fan = fanout(handed, total.cost_usd ?? 0)
  const top = []
  for (const { session, whole, ...part } of fan.top) {
    const { firstPrompt } = await foldWhole(store, session.id)
    top.push({
      id: session.id,
      ...part,
      session_cost_usd: whole,
      id_short: session.id.slice(0, 8),
      title: titleOf(session, firstPrompt, settings, text),
      repo: repoOf(session, settings),
      url: linkOf(session),
    })
  }
  const toolsWith = (what: 'tool_calls' | 'failures' | 'denials') =>
    Object.fromEntries([...byTool].filter(([, n]) => n[what]).map(([tool, n]) => [tool, n[what]]))
  const doc = {
    window: q.window,
    group_by: by,
    ...figures(total, [...COUNTS, 'working']),
    sessions_truncated: active.length >= MAX_SESSIONS,
    events_by_hook: Object.fromEntries(hooks),
    tool_calls_by_tool: toolsWith('tool_calls'),
    failures_by_tool: toolsWith('failures'),
    denials_by_tool: toolsWith('denials'),
    causes: causes.rows(),
    groups: Object.fromEntries(rows),
    ...(q.timeline ? { timeline: cells } : {}),
    days: days.rows(),
    days_split_by: byModel ? 'model' : by,
    delegation: { ...fan, top },
    ...figures(total, SPENT),
    coverage: coverageOf(total.transcripts_missing ?? 0, unpriced),
    cost_label: COST_LABEL,
  }
  return stamped(doc, newest, scope)
}

const coverageOf = (missing: number, unpriced: number) =>
  'tokens and cost cover the whole transcript of each session active in the window; ' +
  (missing
    ? `they omit ${missing} session(s) whose transcript was missing or unreadable`
    : "every session's transcript was read") +
  (unpriced ? `; cost omits ${unpriced} session(s) that could not be priced in full` : '')

/** Where session time went, who waits on a person now, and which tools are slow. */
export async function flow(scope: Scope, q: { window: string }) {
  const { store, settings, now } = scope
  const windowMs = parseWindow(q.window)
  const active = await activeSessions(scope, windowMs)
  let newest = newestOf(active)
  const total = { working: 0, waiting: 0, idle: 0 }
  const waits: number[] = []
  const tools = new Map<string, number[]>()
  const rows = []
  let orphaned = 0
  const states = ['working', 'waiting', 'idle'] as const

  for (const session of active) {
    const fold = await foldSince(store, session.id, now - windowMs)
    const { firstPrompt } = await foldWhole(store, session.id)
    newest = Math.max(newest, fold.newest)
    const time = split(session, fold, now)
    for (const state of states) total[state] += time.spent[state]
    waits.push(...time.waits.map((ms) => ms / 1000))
    orphaned += fold.open(session, now).orphaned
    for (const [tool, ms] of fold.durations) {
      if (!tools.has(tool)) tools.set(tool, [])
      tools.get(tool)!.push(ms)
    }
    rows.push({
      id: session.id,
      id_short: session.id.slice(0, 8),
      title: titleOf(session, firstPrompt, settings, textOn(scope)),
      repo: repoOf(session, settings),
      branch: branchOf(session.metadata),
      state: stateOf(session, fold, now) as State,
      working_s: wholeSeconds(time.spent.working),
      waiting_s: wholeSeconds(time.spent.waiting),
      idle_s: wholeSeconds(time.spent.idle),
      url: linkOf(session),
    })
  }
  rows.sort((a, b) => b.waiting_s - a.waiting_s || b.working_s - a.working_s)
  const slow = [...tools].map(([tool, ms]) => ({
    tool,
    calls: ms.length,
    p50_ms: percentile(ms, 0.5)!,
    p95_ms: percentile(ms, 0.95)!,
    max_ms: percentile(ms, 1)!,
    total_s: round(ms.reduce((a, b) => a + b, 0) / 1000, 1),
  }))
  slow.sort((a, b) => b.p95_ms - a.p95_ms || b.calls - a.calls)
  const clock = total.working + total.waiting + total.idle
  const asks = await asksOf(scope, active)
  const doc = {
    window: q.window,
    sessions: active.length,
    sessions_truncated: active.length >= MAX_SESSIONS,
    time: Object.fromEntries(
      states.map((state) => [
        state,
        {
          seconds: wholeSeconds(total[state]),
          share: clock ? round(total[state] / clock, 3) : null,
        },
      ]),
    ),
    waits: {
      count: waits.length,
      p50_s: percentile(waits, 0.5),
      p95_s: percentile(waits, 0.95),
      max_s: percentile(waits, 1),
    },
    needs_you: asks.waiting,
    needs_you_count: asks.waiting.length,
    slow_tools: slow.slice(0, FLOW_ROWS),
    orphaned_tool_calls: orphaned,
    by_session: rows.slice(0, FLOW_ROWS),
    by_session_truncated: rows.length > FLOW_ROWS,
    how_time_is_counted:
      'session time, so sessions that ran side by side add up; an ended session, or one ' +
      `quiet for over ${LONG_IDLE / HOUR} h, stops at its last event`,
  }
  return stamped(doc, newest, scope)
}

// Equal-width half-open buckets. End just after the snapshot millisecond.
export async function activity({ store, now }: Scope, { seconds }: { seconds: number }) {
  const bins = 24
  const step = (seconds * 1000) / bins
  const start = now + 1 - seconds * 1000
  const limit = 1000
  const rows = await store.getActivityBuckets(start, step, bins, limit)
  return { available: true, start, step, bins, limit, rows }
}
