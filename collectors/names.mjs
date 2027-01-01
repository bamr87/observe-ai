#!/usr/bin/env node
// Gives sessions names that a person can read, from what the server recorded.
//
// The hooks file a session under its folder's name and call it
// `<branch>:<id>:claude`. Most subagents have no name at all. This works out:
//
//   projects    the repository the work was in: a worktree counts as its
//               repository, a home or temporary folder as "No repository"
//   titles      <the first prompt, about 60 characters> · <repository>@<branch>
//   agents      a subagent's task, type and model. Claude Code's own calls
//               become "side call · …"
//   metadata    repository, its address, worktree, host, runtime, and the pull
//               requests and issues that the session acted on, under one key
//   unassigned  projects for sessions that have none; only when you name it
//
// It writes nothing without --apply. A name that a person chose stays: only an
// empty name, or one the hooks made, is replaced. Every change goes into a
// journal first, and --undo puts a run back, except what has changed since.
//
// Run it on the machine where the agents work, because git answers there.
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { redactText } from '../app/server/src/platform/redact.ts'
import { client, clip, loadState, saveState, token } from './lib.mjs'

export const PARTS = ['projects', 'titles', 'agents', 'metadata', 'unassigned']
const WINDOWS = { '24h': 24, '7d': 7 * 24, '30d': 30 * 24, all: null }
const KINDS = {
  project: "sessions moved to their repository's project",
  title: 'sessions given a title',
  agent: 'subagents named',
  metadata: 'sessions given links and facts',
}
const NO_REPO = 'no-repo'
/** Projects that the server and the collectors make without being asked. */
const OWN_PROJECTS = [NO_REPO, 'unnamed', 'claude-code', 'grok-agent-host', 'grok-bot']
const NOTHING_ASKED = '(nothing asked)'
const SIDE_CALL = 'side call'
/** How Claude Code's answer to its own request for a compaction starts. */
const COMPACTED = /^\s*<(?:analysis|summary)>/
const LAUNCHERS = ['Agent', 'Task']
const TASK_CHARS = 60
const TEXT_CHARS = 300
const RUN_CHARS = 120
const RUN_FIELDS = 20
/** The server's own limits: app/server/src/limits.ts. */
const NAME_CHARS = 200
const METADATA_CHARS = 64 * 1024
const MAX_LISTED = 10_000
/** The hook names a session and records its branch while it runs. Let it go first. */
const QUIET_MS = 3_600_000
/** The server takes 300 changes a minute from a tenant. This leaves some for people. */
const CHANGE_EVERY_MS = 250
const SHOWN = 10
/** What PATCH calls a field, and what GET calls it. */
const AGENT_FIELDS = { name: 'name', description: 'description', agent_type: 'agentType' }

const HELP = `node collectors/names.mjs [options]

  --window 24h|7d|30d|all   how far back a session's last activity may lie (24h)
  --parts a,b               any of ${PARTS.join(', ')}
                            (all but unassigned)
  --apply                   write; without it nothing is written
  --changed                 with --apply: skip sessions quiet since the last such run
  --runs                    list the runs that wrote, newest first
  --undo RUN                put a run back; a preview without --apply
  --full                    print every change
  --json                    print the plan as JSON and write nothing
  --key NAME                the metadata key to write under (NAMES_KEY, or observe)
  --runs-file FILE          {"runs": {"<session id>": {…}}}: what started each session

Settings: OBSERVE_AI_URL, OBSERVE_AI_MEMBER_TOKEN or OBSERVE_AI_MEMBER_TOKEN_FILE,
NAMES_KEY, NAMES_STATE (~/.observe-ai/names).`

const quoted = encodeURIComponent
const slugify = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
const joined = (parts, by) => parts.filter(Boolean).join(by)
/** As the server would store it, so that what is read back is what was written. */
const asName = (text) => text.slice(0, NAME_CHARS).toWellFormed().trim()

// ── Reading and writing ─────────────────────────────────────────────────────

const WRITES = [
  ['POST', /^\/api\/projects$/],
  ['PATCH', /^\/api\/sessions\/[^/]+(?:\/metadata)?$/],
  ['PATCH', /^\/api\/agents\/[^/]+$/],
]

/** The server, as this program uses it: any read, and only the changes in WRITES. */
export function connect({ call, bearer, everyMs = CHANGE_EVERY_MS }) {
  let next = 0
  return {
    read: (path) => call(path, { bearer, timeout: 120_000 }),
    /** A session's events, a page at a time. */
    events: (id, query = '') =>
      call.pages(`/api/sessions/${quoted(id)}/events${query}`, { bearer, timeout: 120_000 }),
    async change(method, path, body) {
      if (!WRITES.some(([m, rx]) => m === method && rx.test(path))) {
        throw new Error(`${method} ${path} is not a change that this program makes`)
      }
      await sleep(Math.max(0, next - Date.now()))
      next = Date.now() + everyMs
      return call(path, { bearer, method, body })
    },
  }
}

/** The JSON merge patch that turns `old` into `now`. Null removes a key. */
export function mergePatch(old, now) {
  const patch = {}
  for (const key of Object.keys(old)) if (!(key in now)) patch[key] = null
  const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  for (const [key, value] of Object.entries(now)) {
    if (isDeepStrictEqual(old[key], value)) continue
    patch[key] = plain(value) && plain(old[key]) ? mergePatch(old[key], value) : value
  }
  return patch
}

// ── Which repository ────────────────────────────────────────────────────────

function git(cwd, ...args) {
  // Set by a git hook, these would answer for another repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/.test(k)))
  const done = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: 5_000,
    env: { ...env, GIT_OPTIONAL_LOCKS: '0' },
  })
  return done.status === 0 ? done.stdout.trim() : ''
}

/** A git remote as the address of its page, without any login in it. '' for a local path. */
export function webAddress(remote) {
  const m =
    /^(?:https?:\/\/|ssh:\/\/|git:\/\/)?(?:[^@/]+@)?([\w.-]+\.[a-z]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/.exec(
      remote.trim(),
    )
  return m ? `https://${m[1]}/${m[2]}` : ''
}

/** The main checkout behind a folder on this machine, '' when git does not know one. */
export function rootOf(cwd) {
  if (!isAbsolute(cwd) || !existsSync(cwd)) return ''
  const [top, common = ''] = git(
    cwd,
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--git-common-dir',
  ).split('\n')
  if (common.endsWith('/.git')) return common.slice(0, -'/.git'.length) // shared by worktrees
  if (common.includes('/.git/modules/')) return common.replace('/.git/modules/', '/') // a submodule
  return top
}

const isScratch = (folder) =>
  /\/(?:tmp|var\/folders)\//.test(`${folder}/`) ||
  folder === homedir() ||
  /^\/(?:home|Users)\/[^/]+$/.test(folder)

/** What git on this machine says about folders, asked once for each. */
export function repositories() {
  const seen = new Map()
  /** { root, name, url }, or null when git cannot say. The name is '' for a scratch folder. */
  return (cwd) => {
    if (!seen.has(cwd)) {
      const root = rootOf(cwd)
      const url = root && webAddress(git(cwd, 'remote', 'get-url', 'origin'))
      const name = isScratch(root) ? '' : basename(url || root)
      seen.set(cwd, root ? { root, name, url: name && url } : null)
    }
    return seen.get(cwd)
  }
}

// ── What a session should be called ─────────────────────────────────────────

/** True for a name that no person chose: none, `<branch>:<id>:claude`, or one with the id in it. */
export function hookMade(slug, id) {
  const start = `:${id.split('-')[0]}`
  return (
    !slug ||
    slug.includes(id) ||
    slug === id.slice(0, 8) || // what --undo leaves
    slug.endsWith(start) ||
    slug.replace(/:\w+$/, '').endsWith(start)
  )
}

/** claude-opus-5-6 becomes Opus 5.6. Any other model keeps its own name. */
export function modelName(model) {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model)
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : model
}

/** What the person wrote: not what an editor put in front, and '' for a prompt the agent sent itself. */
export function ownWords(prompt) {
  if (typeof prompt !== 'string') return '' // a tenant that keeps no text has a length here
  const text = prompt.replace(/^(?:\s*<(ide_\w+)>[\s\S]*?<\/\1>)+/, '')
  return text.trimStart().startsWith('<') ? '' : text
}

/** Masked and on one line. With `textOn` false it is '': the tenant keeps no text. */
export const cleaner = (textOn) => (text, max) =>
  textOn && typeof text === 'string'
    ? clip(
        redactText(text.slice(0, 20_000), () => {}),
        max,
      ).toWellFormed()
    : ''

async function titleOf({ session, api, clean, where }) {
  let asked = 0
  let words = ''
  for await (const page of api.events(session.id, '?hookName=UserPromptSubmit')) {
    asked += page.length
    words = page.map((e) => ownWords(e.payload?.prompt)).find((w) => w.trim()) ?? ''
    if (words) break
  }
  if (!asked) {
    // The hooks may have been off. The transcript is the other record.
    const stats = await api
      .read(`/api/sessions/${quoted(session.id)}/transcript-stats`)
      .catch((err) => {
        if (!err.status) throw err
        return null // the server cannot read it
      })
    const prompts = stats?.prompts ?? []
    asked = prompts.length
    words = prompts.map((p) => ownWords(p.text)).find((w) => w.trim()) ?? ''
  }
  const what = asked ? clean(words, TASK_CHARS) : NOTHING_ASKED
  return what && asName(joined([what, where], ' · '))
}

/** What the events say about subagents: what each was asked, which did any work, and their types. */
async function subagentsIn(events) {
  const asked = new Map()
  const worked = new Set()
  const types = new Map()
  for await (const page of events) {
    for (const { agentId, hookName, payload: p } of page) {
      const launched = LAUNCHERS.includes(p?.tool_name) && p.tool_response?.agentId
      if (launched) asked.set(String(launched), p.tool_input ?? {})
      if (hookName !== 'SubagentStop') worked.add(agentId)
      if (/^Subagent(?:Start|Stop)$/.test(hookName) && p?.agent_type) {
        types.set(agentId, String(p.agent_type))
      }
    }
  }
  return { asked, types, worked: (id) => worked.has(id) || asked.has(id) }
}

/** The fields that a subagent lacks. Its task comes first: nearly every type is `general-purpose`. */
function agentWords({ stored, seen, asked = {}, worked, type, clean }) {
  const task = stored.description || asked.description || seen.description
  const kind = stored.agentType || asked.subagent_type || seen.agent_type || type || ''
  const model = modelName(seen.model ?? '')
  const said = seen.last_message ?? ''
  let name
  if (worked) {
    const what = clean(task || said, TASK_CHARS)
    const extra = joined([kind, model], ', ')
    name = what && extra ? `${what} (${extra})` : what || extra
  } else {
    const what = COMPACTED.test(said) ? 'compaction summary' : clean(said, TASK_CHARS)
    name = joined([SIDE_CALL, what], ' · ') + (model ? ` (${model})` : '')
  }
  const want = {
    name: asName(name),
    description: clean(task, TEXT_CHARS),
    agent_type: asName(String(kind)),
  }
  return Object.fromEntries(
    Object.entries(want).filter(([field, value]) => value && !stored[AGENT_FIELDS[field]]),
  )
}

/** What the session belongs to. Only what is known. A pull request that it only read is left out. */
function factsOf({ detail, repo, run }) {
  const acted = (kind) =>
    (detail.links?.refs ?? [])
      .filter((r) => r.how !== 'read' && r.kind === kind)
      .map((r) => `${r.repo}#${r.number}`)
  const { worktree, host, runtime } = detail.session
  const facts = {
    repo: repo.name,
    repo_url: repo.url,
    worktree,
    host,
    runtime,
    pull_requests: acted('pull'),
    issues: acted('issues'),
    run,
  }
  const known = (v) => (v && typeof v === 'object' ? Object.keys(v).length > 0 : Boolean(v))
  return Object.fromEntries(Object.entries(facts).filter(([, v]) => known(v)))
}

/** --runs-file: every text, number, true and false that it has for a session, as short texts. */
export function readRuns(file) {
  if (!file) return () => ({})
  let runs
  try {
    runs = JSON.parse(readFileSync(file, 'utf8'))?.runs
  } catch (err) {
    throw new Error(`--runs-file: ${err.message}`)
  }
  if (!runs || typeof runs !== 'object') throw new Error(`--runs-file: no "runs" in ${file}`)
  const clean = cleaner(true)
  return (id) =>
    Object.fromEntries(
      Object.entries(Object.hasOwn(runs, id) ? (runs[id] ?? {}) : {})
        .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v) && v !== '')
        .slice(0, RUN_FIELDS)
        .map(([k, v]) => [k, clean(String(v), RUN_CHARS)]),
    )
}

// ── The plan ────────────────────────────────────────────────────────────────

/** Projects made without a person. Any other was made by one, and its sessions stay in it. */
function madeProjects(sessions, repoOf, key) {
  const made = new Set(OWN_PROJECTS)
  const add = (name) => name && made.add(slugify(name))
  for (const s of sessions) {
    const cwd = s.startCwd ?? ''
    add(basename(cwd))
    add(basename(dirname(s.transcriptPath ?? '')))
    // The server files a worktree under the project of the folder that it is in.
    add(/\/([^/.][^/]*)(?:\/\.[^/]+)*\/\.?worktrees?\//i.exec(cwd)?.[1])
    const here = repoOf(cwd)
    add(here?.name)
    add(here && basename(here.root))
    add(s.metadata?.[key]?.repo) // an earlier run of this program
  }
  return made
}

/** The changes for one session, and whether something has to wait until it goes on. */
async function planSession(session, { parts, made, repoOf, api, clean, textOn, key, runOf, now }) {
  const { id, projectSlug: project } = session
  const out = []
  let waits = false
  const change = (kind, target, before, after, more) =>
    out.push({ kind, session: id, id: target, before, after, ...more })

  const stored = parts.has('agents') ? await api.read(`/api/sessions/${quoted(id)}/agents`) : []
  const nameless = stored.filter((a) => a.id !== id && !a.name)
  // Git knows best. Where it cannot be asked, because the folder is gone or on
  // another machine, what it said before stands, and else the path decides.
  const old = session.metadata?.[key] ?? {}
  let repo = repoOf(session.startCwd ?? '')
  if (!repo && old.repo_url) repo = { name: old.repo, url: old.repo_url }

  let detail
  if (!repo || nameless.length || parts.has('titles') || parts.has('metadata')) {
    const include = joined([nameless.length && 'subagents', parts.has('metadata') && 'links'], ',')
    detail = await api.read(
      `/api/insights/session?session=${quoted(id)}&include=${include || 'summary'}`,
    )
    if (!detail.available) throw Object.assign(new Error(detail.reason), { status: 503 })
  }
  repo ??= { name: detail.session.repo ?? '', url: '' }

  // The Grok Bot collector names its own.
  const bot = session.agentClasses?.[0] === 'grok-bot'
  const want = bot ? 'grok-bot' : slugify(repo.name ?? '') || NO_REPO
  if (
    project !== want &&
    (project ? parts.has('projects') && made.has(project) : parts.has('unassigned'))
  ) {
    change('project', id, project ?? null, want)
  }

  if (parts.has('titles') && textOn && !bot && hookMade(session.slug, id)) {
    const branch = detail.session.branch
    const where = joined([repo.name, branch !== 'HEAD' && branch], '@')
    const title = await titleOf({ session, api, clean, where })
    const running = !session.stoppedAt && now - (session.lastActivity ?? 0) < QUIET_MS
    if (running && (!session.slug || !title || title.startsWith(NOTHING_ASKED))) waits = true
    else if (title && title !== session.slug) change('title', id, session.slug || null, title)
  }

  if (parts.has('metadata')) {
    const facts = factsOf({ detail, repo, run: runOf(id) })
    if (!isDeepStrictEqual(old, facts)) {
      const whole = JSON.stringify({ ...session.metadata, [key]: facts })
      if (whole.length > METADATA_CHARS) {
        throw Object.assign(new Error('its metadata would be too large'), { status: 413 })
      }
      change('metadata', id, session.metadata?.[key] ?? null, facts, { key })
    }
  }

  if (nameless.length) {
    const seen = new Map((detail.subagents ?? []).map((a) => [a.id, a]))
    const ended = nameless.filter((a) => seen.get(a.id)?.ended_at)
    // One that is still working: its model and last words are not known yet.
    waits ||= nameless.some((a) => seen.get(a.id)?.started_at && !seen.get(a.id).ended_at)
    const all = ended.length ? await subagentsIn(api.events(id)) : null
    for (const agent of ended) {
      const words = agentWords({
        stored: agent,
        seen: seen.get(agent.id),
        asked: all.asked.get(agent.id),
        worked: all.worked(agent.id),
        type: all.types.get(agent.id),
        clean,
      })
      const before = Object.fromEntries(
        Object.keys(words).map((field) => [field, agent[AGENT_FIELDS[field]] ?? null]),
      )
      if (Object.keys(words).length) change('agent', agent.id, before, words)
    }
  }
  return { changes: out, waits }
}

/** One wrong session is reported and passed by. A lost connection or a refused token ends the run. */
const endsTheRun = (err) => !err.status || [401, 403, 507].includes(err.status)

/** Every change, and the sessions that are done with: read in full, with nothing left waiting. */
export async function plan({ api, window, parts, key, runOf, only = null, now = Date.now() }) {
  const hours = WINDOWS[window]
  const since = hours ? now - hours * 3_600_000 : 1
  const sessions = await api.read(`/api/sessions/recent?limit=${MAX_LISTED}&since=${since}`)
  const { settings } = await api.read('/api/tenant')
  const textOn = settings.content !== 'metadata'
  const repoOf = repositories()
  const made = madeProjects(sessions, repoOf, key)
  const shared = { parts, made, repoOf, api, clean: cleaner(textOn), textOn, key, runOf, now }
  const changes = []
  const done = {}
  const failed = []
  let skipped = 0
  for (const session of sessions) {
    if (only && only[session.id] === session.lastActivity) {
      skipped++
      continue
    }
    try {
      const found = await planSession(session, shared)
      changes.push(...found.changes)
      if (!found.waits) done[session.id] = session.lastActivity
    } catch (err) {
      if (endsTheRun(err)) throw err
      failed.push(`session ${session.id.slice(0, 8)}: ${err.message}`)
    }
  }
  if (sessions.length === MAX_LISTED) failed.push(`sessions before the newest ${MAX_LISTED}`)
  return {
    window,
    parts: PARTS.filter((p) => parts.has(p)),
    sessions: sessions.length,
    unchanged_skipped: skipped,
    changes,
    failed,
    done,
  }
}

// ── Applying and undoing ────────────────────────────────────────────────────

/** What the store holds now where `change` would write. Undefined when it is gone. */
async function current(api, { kind, id, key, after }) {
  const path = kind === 'agent' ? `/api/agents/${quoted(id)}` : `/api/sessions/${quoted(id)}`
  let row
  try {
    row = await api.read(path)
  } catch (err) {
    if (err.status === 404) return undefined
    throw err
  }
  if (kind === 'agent') {
    return Object.fromEntries(Object.keys(after).map((f) => [f, row[AGENT_FIELDS[f]] ?? null]))
  }
  if (kind === 'metadata') return row.metadata?.[key] ?? null
  return row[kind === 'project' ? 'projectSlug' : 'slug'] || null
}

async function projectId(api, slug) {
  for (let tries = 0; ; tries++) {
    const found = (await api.read('/api/projects')).find((p) => p.slug === slug)
    if (found) return found.id
    const name = slug === NO_REPO ? 'No repository' : slug
    try {
      return (await api.change('POST', '/api/projects', { slug, name })).id
    } catch (err) {
      if (err.status !== 409 || tries) throw err // 409: a hook made it in between
    }
  }
}

async function write(api, { kind, id, key }, old, value) {
  const session = `/api/sessions/${quoted(id)}`
  if (kind === 'agent') return api.change('PATCH', `/api/agents/${quoted(id)}`, value)
  if (kind === 'title') return api.change('PATCH', session, { slug: value })
  if (kind === 'project') {
    return api.change('PATCH', session, { projectId: await projectId(api, value) })
  }
  const patch = value && mergePatch(old ?? {}, value)
  return api.change('PATCH', `${session}/metadata`, { [key]: patch })
}

/** The journal, the sessions that are done with, and a lock: two terminals may run this at once. */
export class State {
  constructor(dir) {
    this.dir = dir
    this.journal = join(dir, 'journal.jsonl')
    this.seenFile = join(dir, 'seen.json')
  }

  /** Returns the function that gives the lock back. */
  lock() {
    // The journal holds names made from prompts.
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    chmodSync(this.dir, 0o700)
    const file = join(this.dir, 'lock')
    for (let tries = 0; ; tries++) {
      try {
        writeFileSync(file, `${process.pid}`, { flag: 'wx' })
        return () => rmSync(file, { force: true })
      } catch (err) {
        if (err.code !== 'EEXIST') throw err
      }
      if (tries || isRunning(Number(readFileSync(file, 'utf8')))) {
        throw new Error(`another run is writing now: try again when it is done (or remove ${file})`)
      }
      rmSync(file, { force: true }) // left by a run that was killed
    }
  }

  note(run, change) {
    const row = { run, at: new Date().toISOString(), ...change }
    appendFileSync(this.journal, `${JSON.stringify(row)}\n`, { mode: 0o600 })
  }

  rows() {
    if (!existsSync(this.journal)) return []
    const lines = readFileSync(this.journal, 'utf8').split('\n')
    return lines.filter((l) => l.trim()).map((l) => JSON.parse(l))
  }

  newRun(now = Date.now()) {
    const taken = new Set(this.rows().map((r) => r.run))
    const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, '')
    for (let n = 1; ; n++) {
      const run = n === 1 ? stamp : `${stamp}-${n}`
      if (!taken.has(run)) return run
    }
  }

  seen() {
    return loadState(this.seenFile, {})
  }

  remember(done) {
    saveState(this.seenFile, { ...this.seen(), ...done })
  }
}

function isRunning(pid) {
  try {
    return pid > 0 && process.kill(pid, 0)
  } catch (err) {
    return err.code === 'EPERM'
  }
}

/** Write each change that still starts from what the plan read. Journaled first, so a crash loses nothing. */
async function apply({ api, changes, state, run, log, wait }) {
  const result = { run, written: {}, movedOn: [], failed: [] }
  for (const c of changes) {
    let noted = false
    for (let tries = 0; ; tries++) {
      try {
        const now = await current(api, c)
        if (!isDeepStrictEqual(now, c.before)) {
          result.movedOn.push(c)
          break
        }
        if (!noted) state.note(run, c)
        noted = true
        await write(api, c, now, c.after)
        result.written[c.kind] = (result.written[c.kind] ?? 0) + 1
        break
      } catch (err) {
        if (endsTheRun(err)) throw err
        if (err.status === 429 && tries < 3) {
          const seconds = err.retryAfter || 60
          log(`the server takes no more changes now: going on in ${seconds} s`)
          await wait(seconds * 1000)
          continue // from the start: a person may have changed it meanwhile
        }
        result.failed.push({ change: c, why: `${c.kind} ${c.id.slice(0, 12)}: ${err.message}` })
        break
      }
    }
  }
  return result
}

/** The changes that put a run back, newest first, and what cannot be put back. */
async function undoPlan({ api, run, state, key }) {
  const rows = state.rows().filter((r) => r.run === run)
  if (!rows.length) throw new Error(`no run ${run} in ${state.journal}: --runs lists them`)
  const back = []
  const kept = []
  for (const row of rows.reverse()) {
    const r = row.kind === 'metadata' ? { key, ...row } : row
    const label = `${r.kind} ${r.id.slice(0, 12)}`
    const now = await current(api, r)
    if (now === undefined) kept.push(`${label}: it is no longer there`)
    else if (!isDeepStrictEqual(now, r.after)) kept.push(`${label}: changed since, left alone`)
    else if (r.kind === 'project' && r.before === null) {
      kept.push(`${label}: the server cannot take a project away, it stays in ${r.after}`)
    } else {
      // An empty name is refused. A session without one shows as the start of its id.
      const before = r.kind === 'title' && !r.before ? r.id.slice(0, 8) : r.before
      const { run: _run, at: _at, ...same } = r
      back.push({ ...same, before: r.after, after: before })
    }
  }
  return { back, kept }
}

// ── The command ─────────────────────────────────────────────────────────────

function shown(value) {
  if (Array.isArray(value)) return value.join(' ')
  if (value && typeof value === 'object') {
    return Object.entries(value)
      .map(([k, v]) => `${k}=${shown(v)}`)
      .join(', ')
  }
  return value === null || value === undefined || value === '' ? '(none)' : String(value)
}

function report(changes, full, log) {
  for (const [kind, what] of Object.entries(KINDS)) {
    const rows = changes.filter((c) => c.kind === kind)
    if (!rows.length) continue
    log(`\n${rows.length} ${what}`)
    for (const c of full ? rows : rows.slice(0, SHOWN)) {
      log(`  ${c.id.slice(0, 8)}  ${shown(c.before)}  ->  ${shown(c.after)}`)
    }
    if (!full && rows.length > SHOWN) log(`  … ${rows.length - SHOWN} more (--full)`)
  }
}

/** Projects that lose their last session. Only a plan over every session can say. */
async function emptied(api, changes, window) {
  if (window !== 'all') return []
  const left = {}
  for (const c of changes) {
    if (c.kind === 'project' && c.before) left[c.before] = (left[c.before] ?? 0) + 1
  }
  return (await api.read('/api/projects'))
    .filter((p) => p.sessionCount > 0 && (left[p.slug] ?? 0) >= p.sessionCount)
    .map((p) => p.slug)
    .sort()
}

function options(argv) {
  let values
  try {
    values = parseArgs({
      args: argv,
      options: {
        window: { type: 'string', default: '24h' },
        parts: { type: 'string', default: PARTS.slice(0, -1).join(',') },
        apply: { type: 'boolean', default: false },
        changed: { type: 'boolean', default: false },
        undo: { type: 'string' },
        runs: { type: 'boolean', default: false },
        full: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        key: { type: 'string', default: process.env.NAMES_KEY || 'observe' },
        'runs-file': { type: 'string' },
        help: { type: 'boolean', default: false },
      },
    }).values
  } catch (err) {
    throw new Error(err.message)
  }
  const parts = values.parts.split(',').map((p) => p.trim())
  const unknown = parts.filter((p) => p && !PARTS.includes(p))
  if (unknown.length) {
    throw new Error(`unknown part: ${unknown.join(', ')} (use ${PARTS.join(', ')})`)
  }
  if (!Object.hasOwn(WINDOWS, values.window)) {
    throw new Error('--window is 24h, 7d, 30d or all')
  }
  if (values.apply && values.json) throw new Error('--json only previews')
  if (values.changed && !values.apply) throw new Error('--changed needs --apply')
  if (!/^[A-Za-z][\w-]{0,63}$/.test(values.key)) {
    throw new Error('--key is a word of letters, digits, _ and -')
  }
  return { ...values, parts: new Set(parts.filter(Boolean)) }
}

/** Run the command. Returns its exit code. `server` and `wait` are for tests. */
export async function main(
  argv,
  { server, wait = sleep, log = console.log, warn = console.error } = {},
) {
  let args
  try {
    args = options(argv)
  } catch (err) {
    warn(`names: ${err.message}`)
    return 2
  }
  try {
    if (args.help) {
      log(HELP)
      return 0
    }
    const state = new State(process.env.NAMES_STATE || join(homedir(), '.observe-ai', 'names'))
    if (args.runs) {
      const runs = {}
      for (const { run, kind } of state.rows()) {
        runs[run] ??= {}
        runs[run][kind] = (runs[run][kind] ?? 0) + 1
      }
      for (const run of Object.keys(runs).sort().reverse()) log(`${run} ${counted(runs[run])}`)
      return 0
    }
    const api = server ?? connect({ call: client(), bearer: token('OBSERVE_AI_MEMBER_TOKEN') })
    const writeAll = async (changes) => {
      const done = await apply({ api, changes, state, run: state.newRun(), log, wait })
      const some = Object.keys(done.written).length > 0
      const undo = ` (run ${done.run}; to undo: node collectors/names.mjs --undo ${done.run} --apply)`
      log(`wrote ${counted(done.written) || 'nothing'}${some ? undo : ''}`)
      if (done.movedOn.length) {
        log(`${done.movedOn.length} left alone: the value changed after it was read`)
      }
      for (const { why } of done.failed) warn(`failed: ${why}`)
      return done
    }

    if (args.undo) {
      const { back, kept } = await undoPlan({ api, run: args.undo, state, key: args.key })
      report(back, args.full, log)
      if (kept.length) log(`\n${kept.length} cannot be put back`)
      for (const why of args.full ? kept : kept.slice(0, SHOWN)) log(`  ${why}`)
      if (!args.full && kept.length > SHOWN) log(`  … ${kept.length - SHOWN} more (--full)`)
      if (!args.apply) {
        log('\nA preview: nothing was written. Add --apply to put these back.')
        return 0
      }
      const unlock = state.lock()
      try {
        return (await writeAll(back)).failed.length ? 1 : 0
      } finally {
        unlock()
      }
    }

    const wanted = { ...args, api, runOf: readRuns(args['runs-file']) }
    if (!args.apply) {
      const { done: _done, ...doc } = await plan(wanted)
      if (args.json) {
        log(JSON.stringify(doc, null, 2))
        return 0
      }
      report(doc.changes, args.full, log)
      for (const why of doc.failed) warn(`not read: ${why}`)
      const empty = await emptied(api, doc.changes, args.window)
      if (empty.length) {
        log(`\nleft with no session: ${empty.join(', ')} (this never deletes a project)`)
      }
      log(`\nA preview of ${doc.sessions} sessions: nothing was written. Add --apply to write.`)
      return 0
    }

    const unlock = state.lock()
    try {
      const doc = await plan({ ...wanted, only: args.changed ? state.seen() : null })
      const done = await writeAll(doc.changes)
      const again = [...done.movedOn, ...done.failed.map((f) => f.change)].map((c) => c.session)
      state.remember(
        Object.fromEntries(Object.entries(doc.done).filter(([id]) => !again.includes(id))),
      )
      for (const why of doc.failed) warn(`not read: ${why}`)
      return doc.failed.length || done.failed.length ? 1 : 0
    } finally {
      unlock()
    }
  } catch (err) {
    const away = err.cause?.code
    warn(`names: ${away ? `no server at OBSERVE_AI_URL (${away})` : err.message}`)
    return 1
  }
}

const counted = (kinds) =>
  Object.entries(kinds)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([kind, n]) => `${n} ${kind}`)
    .join(', ')

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2))
}
