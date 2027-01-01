// What a session's work belongs to: the pull requests and issues it touched, and
// which agent started which.
//
// A link is made only from an exact match: an address a tool returned, a
// repository and number a call named, or an agent's own id. A branch name or a
// number in a prompt proves nothing, so it is left out.

import { isObject, round, splitLines, type Json } from './text'

/** Strongest first: a pull request that was opened and then read was opened. */
const HOW = ['opened', 'merged', 'changed', 'read'] as const
type How = (typeof HOW)[number]
type Kind = 'pull' | 'issues'
const MAX_REFS = 40
/** Past this, a command is a script with data in it. */
const MAX_COMMAND = 100_000
export const LAUNCHERS: ReadonlySet<unknown> = new Set(['Agent', 'Task'])

const GH_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/(\d+)/
const GH_URL_ALONE = new RegExp(`^${GH_URL.source}$`)
/** One gh command where a shell would run one, and its arguments up to whatever ends it. */
const GH_COMMAND =
  /(?:^|[;&|(])[ \t]*(?:[A-Z_]{1,60}=\S{0,500}[ \t]+)*gh[ \t]+(pr|issue)[ \t]+([a-z-]+)([^\n;&|)]*)/gm
const GH_REPO = /(?:-R|--repo)[=\s]+['"]?([\w.-]+\/[\w.-]+)/
const GH_VERBS: ReadonlyMap<string, How> = new Map([
  ...['edit', 'comment', 'close', 'reopen', 'review', 'ready', 'update-branch'].map(
    (verb): [string, How] => [verb, 'changed'],
  ),
  ...['view', 'diff', 'checks'].map((verb): [string, How] => [verb, 'read']),
  ['merge', 'merged'],
])
/** The tools of GitHub's MCP server, whatever prefix a runtime gives them. */
const MCP_TOOLS: ReadonlyMap<string, [Kind, How]> = new Map([
  ['merge_pull_request', ['pull', 'merged']],
  ['update_pull_request', ['pull', 'changed']],
  ['update_pull_request_branch', ['pull', 'changed']],
  ['pull_request_review_write', ['pull', 'changed']],
  ['pull_request_read', ['pull', 'read']],
  ['add_issue_comment', ['issues', 'changed']],
  ['issue_write', ['issues', 'changed']],
  ['issue_read', ['issues', 'read']],
])
const MCP_NEW = new Set(['create_pull_request', 'issue_write'])

type Found = [repo: string, kind: Kind, number: number, how: How]

/** What a tool returned, as text. */
function returned(payload: Json): string {
  const said = payload.tool_response
  if (isObject(said) && typeof said.stdout === 'string') return said.stdout
  return typeof said === 'string' ? said : (JSON.stringify(said) ?? '')
}

/** A command without its here-documents: that text is given to it, not run. */
export function withoutHeredocs(command: string): string {
  if (!command.includes('<<')) return command
  const kept: string[] = []
  let end: string | null = null
  const lines = command.split('\n')
  // Where each first word of a line is next seen, so an unclosed one costs nothing.
  const lastSeen = new Map<string, number>()
  lines.forEach((l, i) => lastSeen.set(/^\s*(\w+)/.exec(l)?.[1] ?? '', i))
  lines.forEach((l, i) => {
    if (end !== null) {
      if (/^\s*(\w+)/.exec(l)?.[1] !== end) return
      kept.push(l.trimStart().slice(end.length))
      end = null
      return
    }
    const tag = /<<-?\s*['"]?(\w+)/.exec(l)
    if (tag && (lastSeen.get(tag[1]) ?? -1) > i) {
      end = tag[1]
      kept.push(l.slice(0, tag.index))
    } else kept.push(l)
  })
  return kept.join('\n')
}

function* fromShell(all: string, payload: Json): Generator<Found> {
  if (!all.includes('gh')) return
  const command = all.slice(0, MAX_COMMAND)
  // gh prints a new address on a line of its own. That line is the proof, so the
  // call may sit in a script that the command wrote and ran. Any other address in
  // the output is only mentioned.
  const made = new Set([...command.matchAll(/\bgh\s+(pr|issue)\s+create\b/g)].map((m) => m[1]))
  for (const l of made.size ? splitLines(returned(payload)) : []) {
    const m = GH_URL_ALONE.exec(l.trim())
    if (m && made.has(m[2] === 'pull' ? 'pr' : 'issue')) {
      yield [m[1], m[2] as Kind, Number(m[3]), 'opened']
    }
  }
  for (const [, kind, verb, rest] of withoutHeredocs(command).matchAll(GH_COMMAND)) {
    const how = GH_VERBS.get(verb)
    // --auto asks for a merge that may never come.
    if (!how || (how === 'merged' && rest.includes('--auto'))) continue
    const url = GH_URL.exec(rest)
    if (url) {
      yield [url[1], url[2] as Kind, Number(url[3]), how]
      continue
    }
    const repo = GH_REPO.exec(rest)
    const number = /(?:^|\s)#?(\d{1,7})(?=\s|$)/.exec(rest)
    if (repo && number) yield [repo[1], kind === 'pr' ? 'pull' : 'issues', Number(number[1]), how]
  }
}

function* fromMcp(payload: Json): Generator<Found> {
  const name = String(payload.tool_name || '')
    .split('__')
    .pop()!
  const asked = isObject(payload.tool_input) ? payload.tool_input : {}
  const number = asked.pullNumber || asked.pull_number || asked.issue_number
  if (MCP_NEW.has(name) && !number) {
    const m = GH_URL.exec(returned(payload))
    if (m) yield [m[1], m[2] as Kind, Number(m[3]), 'opened']
    return
  }
  const tool = MCP_TOOLS.get(name)
  if (!tool || !/^\d{1,15}$/.test(String(number)) || !asked.owner || !asked.repo) return
  const [kind, how] = tool
  if (how === 'merged' && !/merged\\?"\s*:\s*true/.test(returned(payload))) return
  yield [`${asked.owner}/${asked.repo}`.slice(0, 200), kind, Number(number), how]
}

export interface Ref {
  repo: string
  number: number
  kind: Kind
  /** Everything the session did to it, the strongest first. */
  did: How[]
  how: How
  url: string
}

/** The pull requests and issues a session acted on. */
export class Refs {
  private found = new Map<string, { ref: Omit<Ref, 'how' | 'url'>; at: number }>()

  constructor(private most: number) {}

  /** `at` orders the events. Only calls that succeeded count. */
  push(payload: Json, at: number): void {
    const input = isObject(payload.tool_input) ? payload.tool_input : {}
    const command = input.command || input.cmd
    const all = typeof command === 'string' ? fromShell(command, payload) : fromMcp(payload)
    for (const [repo, kind, number, how] of all) {
      const key = `${repo.toLowerCase()}#${number}`
      let seen = this.found.get(key)
      if (!seen) {
        if (this.found.size >= this.most) continue
        seen = { ref: { repo, number, kind, did: [] }, at }
        this.found.set(key, seen)
      }
      seen.at = at
      if (!seen.ref.did.includes(how)) seen.ref.did.push(how)
      if (kind === 'pull') seen.ref.kind = kind // GitHub answers for these under /issues/ too
    }
  }

  /** The strongest link first, and of equals the newest. */
  list(): { refs: Ref[]; refs_omitted: number } {
    const strength = (how: How) => HOW.indexOf(how)
    const rows = [...this.found.values()].map(({ ref, at }) => {
      const did = [...ref.did].sort((a, b) => strength(a) - strength(b))
      const url = `https://github.com/${ref.repo}/${ref.kind}/${ref.number}`
      return { at, row: { ...ref, did, how: did[0], url } }
    })
    rows.sort((a, b) => strength(a.row.how) - strength(b.row.how) || b.at - a.at)
    return {
      refs: rows.slice(0, MAX_REFS).map((r) => r.row),
      refs_omitted: Math.max(0, rows.length - MAX_REFS),
    }
  }
}

/** {subagent: the agent that started it}, from the calls that launched them. */
export class Launches {
  private callers = new Map<string, string>()
  private started = new Map<string, string>()

  constructor(private most: number) {}

  push(payload: Json, by: string): void {
    if (payload.tool_use_id && this.callers.size < this.most) {
      this.callers.set(String(payload.tool_use_id), by)
    }
    const said = payload.tool_response
    if (isObject(said) && said.agentId && this.started.size < this.most) {
      this.started.set(String(said.agentId), by)
    }
  }

  /** The transcript knows which call started an agent even when the call's answer does not. */
  parents(subagents: Array<{ agentId: string; toolUseId: string | null }>): Map<string, string> {
    const parents = new Map(this.started)
    for (const { agentId, toolUseId } of subagents) {
      const by = this.callers.get(toolUseId ?? '')
      if (by && !parents.has(agentId)) parents.set(agentId, by)
    }
    return parents
  }
}

/** The columns of an agent's row that the tree needs. */
export interface AgentNode {
  id: string
  main: boolean
  usage_available: boolean
  cost_usd: number | null
  tool_calls: number | null
  started_at: string | null
}
export type InTree<T> = T & {
  /** Null when no launch was recorded. */
  parent: string | null
  depth: number
  /** What an agent and every agent under it did together. */
  with_children: { subagents: number; tool_calls: number | null; cost_usd: number | null }
}

/** A sum with an unknown part is unknown, not a smaller number. */
const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b)
const cents = (value: number | null) => (value === null ? null : round(value, 4))

/**
 * A session's agents in tree order. There are no numbers for the main agent
 * itself: `whole` is what the session did, which is the main agent with its
 * children. Its own cost is what the subagents did not spend.
 */
export function lineage<T extends AgentNode>(
  agents: T[],
  parents: Map<string, string>,
  whole: { tool_calls: number; cost_usd: number | null; delegated_usd: number | null },
  ownTools: number,
): InTree<T>[] {
  const ids = new Set(agents.map((a) => a.id))
  const main = agents.find((a) => a.main)?.id ?? null
  const rows = agents.map((agent): InTree<T> => {
    const parent = agent.id === main ? undefined : parents.get(agent.id)
    const known = parent !== undefined && parent !== agent.id && ids.has(parent)
    return {
      ...agent,
      parent: known ? parent : null,
      depth: 0,
      with_children: { subagents: 0, tool_calls: null, cost_usd: null },
    }
  })
  const under = new Map<string | null, InTree<T>[]>()
  for (const row of rows) {
    if (row.id === main) continue
    const above = row.parent ?? main
    if (!under.has(above)) under.set(above, [])
    under.get(above)!.push(row)
  }
  const byStart = (a: InTree<T>, b: InTree<T>) =>
    Number(a.started_at === null) - Number(b.started_at === null) ||
    ((a.started_at ?? '') < (b.started_at ?? '') ? -1 : a.started_at === b.started_at ? 0 : 1)

  const out: InTree<T>[] = []
  const seen = new Set<string>()
  const walk = (row: InTree<T>, depth: number) => {
    seen.add(row.id)
    row.depth = depth
    out.push(row)
    const sum = { subagents: 0, tool_calls: row.tool_calls, cost_usd: row.cost_usd }
    for (const child of (under.get(row.id) ?? []).sort(byStart)) {
      if (seen.has(child.id)) continue
      const below = walk(child, depth + 1)
      // An agent that left only a stop event did nothing this can count.
      const counts = child.parent !== null || child.usage_available || !!child.tool_calls
      sum.subagents += below.subagents + Number(counts)
      sum.tool_calls = add(sum.tool_calls, below.tool_calls)
      sum.cost_usd = add(sum.cost_usd, below.cost_usd)
    }
    row.with_children = { ...sum, cost_usd: cents(sum.cost_usd) }
    if (row.id === main) {
      row.with_children.tool_calls = whole.tool_calls
      row.with_children.cost_usd = whole.cost_usd
      row.tool_calls = ownTools
      if (whole.cost_usd !== null && whole.delegated_usd !== null) {
        row.usage_available = true
        row.cost_usd = cents(whole.cost_usd - whole.delegated_usd)
      }
    }
    return sum
  }
  const first = rows.filter((r) => r.id === main)
  for (const row of [...first, ...rows]) {
    // A launch loop, or a store without the main agent: still listed, at the top.
    if (!seen.has(row.id)) walk(row, row.id === main ? 0 : 1)
  }
  return out
}
