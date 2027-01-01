// names.mjs: a preview writes nothing, a person's names stay, a run can be
// undone, and no secret goes where it should not. A small server with the real
// one's write rules answers on a local port.
import { execFile, execFileSync } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { client } from '../../collectors/lib.mjs'
import {
  connect,
  hookMade,
  main,
  mergePatch,
  modelName,
  ownWords,
  PARTS,
  rootOf,
  State,
  webAddress,
} from '../../collectors/names.mjs'
import { SECRETS } from '../fixtures/secrets.mjs'

const TOKEN = `oai_${'m'.repeat(12)}_${'S'.repeat(43)}`
const GITHUB = SECRETS['github-token']
const NOW = Date.now()
const HOUR = 3_600_000
const ALL = PARTS.join(',')

const sid = (start) => `${start}-1111-2222-3333-444444444444`
const TREE = sid('a1111111') // in a worktree, filed under the worktree's folder
const HOME = sid('b1111111') // started in the home folder; its prompt holds a token
const NAMED = sid('c1111111') // a person named it, and filed it by hand
const LIVE = sid('d1111111') // running, and the hook has not named it yet
const LOOSE = sid('e1111111') // quiet, with no name and no project
const BOT = sid('f1111111') // the Grok Bot collector names its own
const UNSEEN = sid('a2222222') // its prompt never reached the hooks; the transcript has it
const EMPTY = sid('b2222222') // opened and closed again
const NOTICE = sid('c2222222') // only the agent itself wrote in it
const WITHHELD = sid('d2222222') // from when the tenant kept no text

const session = (id, startCwd, projectSlug, slug, more = {}) => ({
  id,
  projectSlug,
  slug,
  startCwd,
  stoppedAt: null,
  lastActivity: NOW - 2 * HOUR,
  agentClasses: ['claude-code'],
  transcriptPath: `/home/someone/.claude/projects/-x/${id}.jsonl`,
  metadata: null,
  ...more,
})
const event = (id, ago, hookName, payload = {}, agentId = id) => ({
  id: NOW - ago,
  agentId,
  hookName,
  timestamp: NOW - ago,
  payload,
})
const agent = (id, more = {}) => ({
  id,
  name: null,
  description: null,
  agentType: null,
  agentClass: 'claude-code',
  ...more,
})
const onMain = { git: { branch: 'main' } }

const SESSIONS = () =>
  Object.fromEntries(
    [
      session(
        TREE,
        '/home/someone/shop/.fleet/wt/fix-it',
        'fix-it',
        `fix/it:${TREE.slice(0, 8)}:claude`,
        { metadata: { git: { branch: 'fix/it' }, permission_mode: 'auto' } },
      ),
      session(HOME, '/home/someone', 'someone', `HEAD:${HOME.slice(0, 8)}:claude`, {
        metadata: { git: { branch: 'HEAD' } },
      }),
      session(NAMED, '/home/someone/site', 'my-own-pile', 'The one that broke login'),
      session(LIVE, '/home/someone/site', 'site', null, { lastActivity: NOW - 60_000 }),
      session(LOOSE, '/Users/someone/work/shop', null, null),
      session(BOT, '/home/someone', 'grok-bot', 'grok-bot', {
        agentClasses: ['grok-bot'],
        transcriptPath: null,
      }),
      ...[UNSEEN, EMPTY, NOTICE, WITHHELD].map((id) =>
        session(id, '/home/someone/site', 'site', `main:${id.slice(0, 8)}:claude`, {
          metadata: onMain,
        }),
      ),
    ].map((s) => [s.id, s]),
  )

const EVENTS = {
  [TREE]: [
    event(TREE, 4 * HOUR, 'UserPromptSubmit', {
      prompt:
        '<ide_opened_file>The user opened /x</ide_opened_file>\nfix the adapter so that a long prompt is cut where a person would stop reading',
    }),
    event(TREE, 3 * HOUR, 'PreToolUse', { tool_name: 'Read' }, 'review'),
    event(TREE, 3 * HOUR - 1, 'PostToolUse', {
      tool_name: 'Agent',
      tool_response: { agentId: 'review' },
      tool_input: { description: 'Second read of PR 7', subagent_type: 'general-purpose' },
    }),
    event(
      TREE,
      3 * HOUR - 2,
      'SubagentStop',
      {
        agent_type: 'general-purpose',
        model: 'claude-opus-5-6',
        last_assistant_message: 'It is sound.',
      },
      'review',
    ),
    event(
      TREE,
      3 * HOUR - 3,
      'SubagentStop',
      {
        agent_type: '',
        model: 'claude-haiku-5-5',
        last_assistant_message: 'yes, open the PR',
      },
      'side',
    ),
    event(
      TREE,
      3 * HOUR - 4,
      'SubagentStop',
      { agent_type: '', last_assistant_message: '<summary>\n1. Primary Request: all of it' },
      'summary',
    ),
  ],
  [HOME]: [event(HOME, 2 * HOUR, 'UserPromptSubmit', { prompt: `use ${GITHUB} to push` })],
  [NAMED]: [event(NAMED, 2 * HOUR, 'UserPromptSubmit', { prompt: 'why does login fail' })],
  [LIVE]: [
    event(LIVE, 70_000, 'UserPromptSubmit', { prompt: 'hello' }),
    event(LIVE, 60_000, 'PreToolUse', { tool_name: 'Read' }, 'busy'),
  ],
  [LOOSE]: [event(LOOSE, 2 * HOUR, 'UserPromptSubmit', { prompt: 'tidy the docs' })],
  [BOT]: [event(BOT, 2 * HOUR, 'UserPromptSubmit', { prompt: 'hi' })],
  [UNSEEN]: [event(UNSEEN, 2 * HOUR, 'SessionStart')],
  [EMPTY]: [event(EMPTY, 2 * HOUR, 'SessionStart')],
  [NOTICE]: [
    event(NOTICE, 2 * HOUR, 'UserPromptSubmit', {
      prompt: '<task-notification>done</task-notification>',
    }),
  ],
  [WITHHELD]: [
    event(WITHHELD, 2 * HOUR, 'UserPromptSubmit', { prompt: { withheld: true, chars: 9 } }),
  ],
}
const PROMPTS = {
  [UNSEEN]: [{ text: '<command-name>/clear</command-name>' }, { text: 'launch the game' }],
}
const AGENTS = () => ({
  [TREE]: ['review', 'side', 'summary']
    .map((id) => agent(id))
    .concat(agent(TREE), agent('mine', { name: 'Watcher' })),
  [LIVE]: [agent(LIVE), agent('busy')],
})
const PATHS = {
  [TREE]: { repo: 'shop', worktree: 'fix-it', branch: 'fix/it' },
  [HOME]: { repo: '', branch: 'HEAD' },
  [LOOSE]: { repo: 'shop', branch: '' },
  [BOT]: { repo: '', branch: '' },
  [NAMED]: { repo: 'site', branch: '' },
  [LIVE]: { repo: 'site', branch: '' },
}
const REFS = {
  [TREE]: [
    { repo: 'acme/shop', number: 7, kind: 'pull', did: ['opened'], how: 'opened' },
    { repo: 'acme/shop', number: 9, kind: 'issues', did: ['read'], how: 'read' },
  ],
}

/** SQLite's json_patch (RFC 7396). */
function merged(old, patch) {
  const out = { ...old }
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k]
    else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = merged(out[k] ?? {}, v)
    else out[k] = v
  }
  return out
}

/** What the server does with these requests: app/server/src/routes and platform/gate.ts. */
class Store {
  sessions = SESSIONS()
  agents = AGENTS()
  content = 'redacted'
  writes = []
  refuse = '' // a path that answers 500
  busy = 0 // how many changes to answer with 429
  beforeWrite = null // called once, when the first session is read back
  projects = ['fix-it', 'grok-bot', 'my-own-pile', 'site', 'someone'].map((slug, i) => ({
    id: i + 1,
    slug,
    name: slug,
    sessionCount: Object.values(SESSIONS()).filter((s) => s.projectSlug === slug).length,
  }))

  agentsOf = (id) => (this.agents[id] ??= [agent(id)])
  agent = (id) =>
    Object.values(this.agents)
      .flat()
      .find((a) => a.id === id)

  detail(id) {
    const agents = this.agentsOf(id).map((a) => {
      const own = EVENTS[id].filter((e) => e.agentId === a.id)
      const stop = own.find((e) => e.hookName === 'SubagentStop')
      return {
        id: a.id,
        main: a.id === id,
        name: a.name,
        description: a.description,
        agent_type: a.agentType,
        model: stop?.payload.model ?? null,
        last_message: stop?.payload.last_assistant_message?.replace(/\s+/g, ' ') ?? null,
        started_at: own.length ? new Date(own[0].timestamp).toISOString() : null,
        ended_at: stop ? new Date(stop.timestamp).toISOString() : null,
      }
    })
    const paths = PATHS[id] ?? { repo: 'site', branch: 'main' }
    return {
      available: true,
      session: { id, worktree: '', host: 'xe', runtime: 'Claude Code', ...paths },
      subagents: agents,
      links: { refs: REFS[id] ?? [], refs_omitted: 0 },
    }
  }

  get({ pathname, searchParams }) {
    const parts = pathname.split('/').slice(2).map(decodeURIComponent)
    const id = parts[1]
    if (pathname === '/api/projects') return [200, this.projects]
    if (pathname === '/api/tenant') return [200, { settings: { content: this.content } }]
    if (pathname === '/api/sessions/recent') return [200, Object.values(this.sessions)]
    if (pathname === '/api/insights/session') {
      return [200, this.detail(searchParams.get('session'))]
    }
    if (parts[0] === 'agents') return this.agent(id) ? [200, this.agent(id)] : [404, {}]
    if (parts[0] !== 'sessions' || !this.sessions[id]) return [404, {}]
    if (parts[2] === 'agents') return [200, this.agentsOf(id)]
    if (parts[2] === 'transcript-stats') {
      return PROMPTS[id] ? [200, { prompts: PROMPTS[id] }] : [404, {}]
    }
    if (parts[2] === 'events') {
      // One event a page, and an empty first page: a page may be short and not the last.
      const hook = searchParams.get('hookName')
      const rows = EVENTS[id].filter((e) => !hook || e.hookName === hook)
      const at = Number((searchParams.get('cursor') ?? '-1_0').split('_')[0])
      const next = at + 1 < rows.length ? { 'x-next-cursor': `${at + 1}_0` } : {}
      return [200, at < 0 ? [] : rows.slice(at, at + 1), next]
    }
    const act = this.beforeWrite
    this.beforeWrite = null
    act?.()
    return [200, this.sessions[id]]
  }

  write(method, path, body) {
    if (this.busy > 0) {
      this.busy--
      return [429, { error: { message: 'Over the limit' } }, { 'retry-after': '60' }]
    }
    this.writes.push([method, path, body])
    if (this.refuse && path.includes(this.refuse)) return [500, { error: { message: 'no' } }]
    const [kind, id, part] = path.split('/').slice(2).map(decodeURIComponent)
    if (kind === 'projects') {
      if (this.projects.some((p) => p.slug === body.slug)) return [409, {}]
      this.projects.push({ id: this.projects.length + 1, sessionCount: 0, ...body })
      return [201, this.projects.at(-1)]
    }
    if (kind === 'agents') {
      const { agent_type, ...rest } = body
      Object.assign(this.agent(id), rest, 'agent_type' in body ? { agentType: agent_type } : {})
    } else if (part === 'metadata') {
      this.sessions[id].metadata = merged(this.sessions[id].metadata ?? {}, body)
    } else {
      if ('slug' in body) {
        if (!body.slug.trim()) return [400, {}]
        this.sessions[id].slug = body.slug.trim().slice(0, 200)
      }
      if (body.projectId) {
        this.sessions[id].projectSlug = this.projects.find((p) => p.id === body.projectId).slug
      }
    }
    return [200, { ok: true }]
  }
}

let store
let state
let url
let http
beforeAll(async () => {
  const hash = createHash('sha256').update('S'.repeat(43)).digest('hex')
  http = createServer(async (req, res) => {
    const asked = new URL(req.url, 'http://x')
    if (asked.pathname === '/api/auth/proof') {
      const text = `observe-ai proof ${asked.searchParams.get('nonce')}`
      return res.end(
        JSON.stringify({ proof: createHmac('sha256', hash).update(text).digest('hex') }),
      )
    }
    let body = ''
    for await (const chunk of req) body += chunk
    const [status, answer, headers] =
      req.headers.authorization !== `Bearer ${TOKEN}`
        ? [401, {}]
        : req.method === 'GET'
          ? store.get(asked)
          : store.write(req.method, asked.pathname, JSON.parse(body))
    res.writeHead(status, headers).end(JSON.stringify(answer))
  })
  await new Promise((r) => http.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${http.address().port}`
})
afterAll(() => http.close())
beforeEach(() => {
  store = new Store()
  state = join(mkdtempSync(join(tmpdir(), 'names-')), 'state')
  vi.stubEnv('NAMES_STATE', state)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(join(state, '..'), { recursive: true, force: true })
})

const waits = []
const server = () => connect({ call: client(url), bearer: TOKEN, everyMs: 0 })
async function run(...args) {
  const lines = []
  const log = (line) => lines.push(line)
  const wait = async (ms) => void waits.push(ms)
  const code = await main(args, { server: server(), wait, log, warn: log })
  return { code, out: lines.join('\n') }
}
const by = (id) => store.sessions[id]
const journal = () => new State(state).rows()

describe('the plan', () => {
  it('writes nothing in a preview, and leaves no state', async () => {
    for (const args of [[], ['--window', 'all', '--full'], ['--json']]) {
      expect((await run(...args)).code).toBe(0)
    }
    expect(store.writes).toEqual([])
    expect(existsSync(state)).toBe(false)
  })

  it('gives a session its repository, a title and what it worked on', async () => {
    const runs = join(state, '..', 'runs.json')
    writeFileSync(
      runs,
      JSON.stringify({ runs: { [TREE]: { loop: 'nightly', run_id: 12, empty: '', x: { y: 1 } } } }),
    )
    const { code, out } = await run('--apply', '--runs-file', runs)
    expect(code, out).toBe(0)
    const row = by(TREE)
    expect(row.projectSlug).toBe('shop')
    expect(row.slug).toMatch(/^fix the adapter so that a long prompt is cut .*… · shop@fix\/it$/)
    expect(row.slug.split(' · ')[0].length).toBeLessThanOrEqual(60)
    expect(row.metadata).toEqual({
      git: { branch: 'fix/it' },
      permission_mode: 'auto', // what was there is still there
      observe: {
        repo: 'shop',
        worktree: 'fix-it',
        host: 'xe',
        runtime: 'Claude Code',
        pull_requests: ['acme/shop#7'],
        run: { loop: 'nightly', run_id: '12' },
      },
    })
  })

  it('writes the facts under the key it is given', async () => {
    await run('--apply', '--key', 'harness', '--parts', 'metadata')
    expect(Object.keys(by(TREE).metadata).sort()).toEqual(['git', 'harness', 'permission_mode'])
    // An undo needs no --key: the journal has it.
    await run('--undo', journal()[0].run, '--apply')
    expect(by(TREE)).toEqual(SESSIONS()[TREE])
  })

  it('says what is known of a session without a stored prompt', async () => {
    await run('--apply')
    expect(by(UNSEEN).slug).toBe('launch the game · site@main')
    expect(by(EMPTY).slug).toBe('(nothing asked) · site@main')
    // Something ran in these. What it was is not known.
    expect(by(NOTICE).slug).toBe(SESSIONS()[NOTICE].slug)
    expect(by(WITHHELD).slug).toBe(SESSIONS()[WITHHELD].slug)
  })

  it('files a home folder as no repository, and a detached HEAD as no branch', async () => {
    await run('--apply')
    expect(by(HOME).projectSlug).toBe('no-repo')
    expect(store.writes).toContainEqual([
      'POST',
      '/api/projects',
      { slug: 'no-repo', name: 'No repository' },
    ])
    expect(by(HOME).slug).not.toContain('HEAD')
  })

  it('finds nothing to do the second time', async () => {
    await run('--apply')
    const n = store.writes.length
    const { code, out } = await run('--apply')
    expect([code, store.writes.length]).toEqual([0, n])
    expect(out).toContain('wrote nothing')
  })

  it('leaves what a person named or filed', async () => {
    await run('--apply', '--parts', ALL)
    expect(by(NAMED)).toMatchObject({
      slug: 'The one that broke login',
      projectSlug: 'my-own-pile',
    })
    expect(store.agent('mine').name).toBe('Watcher')
    expect(by(BOT)).toMatchObject({ slug: 'grok-bot', projectSlug: 'grok-bot' })
  })

  it('leaves a running session for the hook to name first', async () => {
    // The hook records the branch only while the session has no name: routes/callbacks.ts.
    await run('--apply', '--changed')
    expect(by(LIVE).slug).toBeNull()
    expect(store.agent('busy').name).toBeNull() // still working: its model is not known yet
    expect(new State(state).seen()).not.toHaveProperty(LIVE) // so it is read again next time
    expect(new State(state).seen()).toHaveProperty(TREE)
  })

  it('files a session without a project only when asked', async () => {
    await run('--apply')
    expect(by(LOOSE)).toMatchObject({ projectSlug: null, slug: 'tidy the docs · shop' })
    await run('--apply', '--parts', 'unassigned')
    expect(by(LOOSE).projectSlug).toBe('shop')
  })

  it("calls subagents by their task, and says which calls are Claude Code's own", async () => {
    await run('--apply')
    expect(store.agent('review')).toMatchObject({
      name: 'Second read of PR 7 (general-purpose, Opus 5.6)',
      description: 'Second read of PR 7',
      agentType: 'general-purpose',
    })
    expect(store.agent('side')).toMatchObject({
      name: 'side call · yes, open the PR (Haiku 5.5)',
      agentType: null,
    })
    expect(store.agent('summary').name).toBe('side call · compaction summary')
    expect(store.agent(TREE).name).toBeNull() // the main agent is the session
  })

  it('keeps a token in a prompt out of titles and the journal', async () => {
    await run('--apply')
    expect(by(HOME).slug).toContain('to push')
    expect(JSON.stringify([store.writes, journal()])).not.toContain(GITHUB)
  })

  it('writes no word of a prompt or an answer for a tenant that keeps no text', async () => {
    store.content = 'metadata'
    expect((await run('--apply')).code).toBe(0)
    const sent = JSON.stringify(store.writes)
    for (const word of ['adapter', 'Second read', 'open the PR', 'to push']) {
      expect(sent).not.toContain(word)
    }
    expect(by(TREE).slug).toBe(SESSIONS()[TREE].slug)
    expect(store.agent('review').name).toBe('general-purpose, Opus 5.6')
  })

  it('keeps what git said on another machine, or before the folder went', async () => {
    const known = { repo: 'storefront', repo_url: 'https://example.com/acme/storefront' }
    by(TREE).metadata.observe = known
    await run('--apply')
    expect(by(TREE).metadata.observe).toMatchObject(known)
    expect(by(TREE)).toMatchObject({ projectSlug: 'storefront' })
    expect(by(TREE).slug).toContain('storefront@fix/it')
  })

  it('does not write more metadata than a session may have', async () => {
    by(TREE).metadata.note = 'x'.repeat(65_500)
    const { code, out } = await run('--apply', '--parts', 'metadata')
    expect(code).toBe(1)
    expect(out).toContain(`session ${TREE.slice(0, 8)}: its metadata would be too large`)
    expect(by(TREE).metadata).not.toHaveProperty('observe')
    expect(by(HOME).metadata).toHaveProperty('observe') // the others go on
  })

  it('says which projects it empties, and only when it has read every session', async () => {
    expect((await run('--window', 'all')).out).toContain('left with no session: fix-it, someone')
    expect((await run()).out).not.toContain('left with no session')
  })
})

describe('writing', () => {
  it('puts a run back and says what it cannot', async () => {
    await run('--apply', '--parts', ALL)
    const { run: id } = journal()[0]
    expect((await run('--runs')).out).toContain(id)
    const n = store.writes.length
    const preview = await run('--undo', id)
    expect([preview.code, store.writes.length]).toEqual([0, n])
    expect(preview.out).toContain('nothing was written')

    by(TREE).slug = 'named by hand since'
    delete store.sessions[EMPTY]
    const { code, out } = await run('--undo', id, '--apply', '--full')
    expect(code, out).toBe(0)
    expect(by(TREE)).toEqual({ ...SESSIONS()[TREE], slug: 'named by hand since' })
    expect(by(HOME)).toEqual(SESSIONS()[HOME])
    expect(store.agents[TREE]).toEqual(AGENTS()[TREE])
    expect(out).toContain('changed since, left alone')
    expect(out).toContain('cannot take a project away')
    expect(out).toContain('it is no longer there')
    expect(by(LOOSE)).toMatchObject({ projectSlug: 'shop', slug: LOOSE.slice(0, 8) })
  })

  it('leaves alone a value that moves between the read and the write', async () => {
    store.beforeWrite = () => Object.values(store.sessions).forEach((s) => (s.slug = 'just now'))
    const { code, out } = await run('--apply', '--parts', 'titles')
    expect([code, store.writes]).toEqual([0, []])
    expect(out).toContain('the value changed after it was read')
  })

  it('fails on a refused write, goes on, and tries it again next time', async () => {
    store.refuse = `/sessions/${TREE}`
    const { code, out } = await run('--apply', '--changed')
    expect(code).toBe(1)
    expect(out).toContain(`failed: title ${TREE.slice(0, 12)}`)
    expect(journal().map((r) => r.session)).toContain(TREE) // noted before it was tried
    expect(store.agent('side').name).toContain('side call')
    expect(new State(state).seen()).not.toHaveProperty(TREE)
    store.refuse = ''
    expect((await run('--apply', '--changed')).code).toBe(0)
    expect(by(TREE).projectSlug).toBe('shop')
  })

  it('waits when the server takes no more changes, then goes on from a fresh read', async () => {
    waits.length = 0
    store.busy = 2
    const { code, out } = await run('--apply', '--parts', 'titles')
    expect(code, out).toBe(0)
    expect(waits).toEqual([60_000, 60_000])
    expect(by(TREE).slug).toContain('fix the adapter')
    expect(new Set(journal().map((r) => r.id)).size).toBe(journal().length) // noted once each
    store.busy = 99
    by(TREE).slug = null
    expect((await run('--apply', '--parts', 'titles')).out).toContain('429: Over the limit')
  })

  it('spreads its changes out', async () => {
    const { change } = connect({ call: async () => ({}), bearer: 'x', everyMs: 30 })
    const start = performance.now()
    for (let i = 0; i < 4; i++) await change('PATCH', '/api/sessions/x', {})
    expect(performance.now() - start).toBeGreaterThan(80)
  })

  it('skips a session that did nothing since, with --changed', async () => {
    await run('--apply', '--changed')
    by(HOME).slug = `main:${HOME.slice(0, 8)}:claude`
    expect((await run('--apply', '--changed')).out).toContain('wrote nothing')
    by(HOME).lastActivity += 1
    expect((await run('--apply', '--changed')).out).toContain('wrote 1 title')
  })

  it('makes only its own changes', async () => {
    for (const [method, path] of [
      ['DELETE', `/api/sessions/${TREE}`],
      ['POST', '/api/sessions/bulk-delete'],
      ['POST', '/api/events'],
      ['PATCH', '/api/projects/1'],
      ['PATCH', `/api/sessions/${TREE}/events`],
    ]) {
      await expect(server().change(method, path, {}), path).rejects.toThrow('is not a change')
    }
    expect(store.writes).toEqual([])
  })

  it('does not write from two runs at once, and takes over from one that was killed', async () => {
    const unlock = new State(state).lock()
    const { code, out } = await run('--apply')
    expect([code, store.writes]).toEqual([1, []])
    expect(out).toContain('another run is writing now')
    unlock()
    const gone = execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' })
    writeFileSync(join(state, 'lock'), gone.trim())
    expect((await run('--apply')).code).toBe(0)
    expect(readdirSync(state).sort()).toEqual(['journal.jsonl', 'seen.json'])
  })

  it('gives two runs in one second their own ids', () => {
    const own = new State(state)
    own.lock()()
    const at = Date.parse('2026-01-01T00:00:00Z')
    for (const want of ['20260101T000000', '20260101T000000-2']) {
      const id = own.newRun(at)
      expect(id).toBe(want)
      own.note(id, { kind: 'title' })
    }
  })

  it('keeps the journal to its owner', async () => {
    await run('--apply')
    expect(statSync(state).mode & 0o777).toBe(0o700)
    expect(statSync(join(state, 'journal.jsonl')).mode & 0o777).toBe(0o600)
  })

  it('says in one line what is wrong', async () => {
    const lines = []
    const warn = (line) => lines.push(line)
    const spare = createServer()
    await new Promise((r) => spare.listen(0, '127.0.0.1', r))
    const { port } = spare.address()
    await new Promise((r) => spare.close(r))
    const down = connect({ call: client(`http://127.0.0.1:${port}`), bearer: TOKEN })
    expect(await main(['--apply'], { server: down, warn })).toBe(1)
    const stranger = connect({ call: client(url), bearer: TOKEN.replace(/S$/, 'T') })
    expect(await main([], { server: stranger, warn })).toBe(1)
    expect(lines).toEqual([
      'names: no server at OBSERVE_AI_URL (ECONNREFUSED)',
      `names: the program at ${url} does not know this token`,
    ])
    expect(await run('--undo', 'nope')).toMatchObject({ code: 1 })
    for (const args of [
      ['--parts', 'names'],
      ['--window', '3h'],
      ['--apply', '--json'],
      ['--changed'],
      ['--key', 'a b'],
      ['--all'],
    ]) {
      expect((await run(...args)).code, args).toBe(2)
    }
  })

  it('runs as a command', async () => {
    const env = { ...process.env, OBSERVE_AI_URL: url, OBSERVE_AI_MEMBER_TOKEN: TOKEN }
    const file = join(import.meta.dirname, '../../collectors/names.mjs')
    const { stdout } = await promisify(execFile)(process.execPath, [file, '--json'], { env })
    expect(JSON.parse(stdout)).toMatchObject({ sessions: 10, failed: [] })
  })
})

describe('the rules', () => {
  it('knows a name that no person chose', () => {
    const start = TREE.slice(0, 8)
    const made = [null, '', `feat/a:b:${start}:claude`, `main:${start}`, `parrot-of-${TREE}`, start]
    const chosen = ['grok-bot', 'deploy: friday', 'main:deadbeef:claude', 'shop@main · fix it']
    for (const slug of made) expect(hookMade(slug, TREE), slug).toBe(true)
    for (const slug of chosen) expect(hookMade(slug, TREE), slug).toBe(false)
  })

  it("reads a prompt without what an editor or the agent's own tags put in it", () => {
    const cases = {
      hello: 'hello',
      '<ide_selection>a</ide_selection><ide_opened_file>b</ide_opened_file> go': ' go',
      '<ide_selection>a</ide_selection>': '',
      '\n<command-name>/x</command-name>': '',
    }
    for (const [prompt, words] of Object.entries(cases)) expect(ownWords(prompt)).toBe(words)
    expect(ownWords(undefined)).toBe('')
  })

  it('turns a remote into an address without its login', () => {
    for (const remote of [
      'https://github.com/acme/shop.git',
      'git@github.com:acme/shop.git',
      `https://someone:${GITHUB}@github.com/acme/shop`,
      'ssh://git@github.com:22/acme/shop.git/',
    ]) {
      expect(webAddress(remote)).toBe('https://github.com/acme/shop')
    }
    for (const local of ['', '/srv/git/x.git', '../x', 'file:///srv/x.git']) {
      expect(webAddress(local), local).toBe('')
    }
  })

  it('makes a patch that turns one document into the other', () => {
    const old = { a: 1, b: { c: 1, d: [1] }, e: 2 }
    for (const now of [
      {},
      { a: 1 },
      { a: 2, b: { c: 1, d: [1, 2] } },
      { b: { x: { y: 1 } }, e: 2 },
      old,
    ]) {
      expect(merged(old, mergePatch(old, now))).toEqual(now)
    }
    expect(mergePatch(old, structuredClone(old))).toEqual({})
  })

  it('says a model as people do', () => {
    for (const [model, want] of [
      ['claude-opus-5-6', 'Opus 5.6'],
      ['claude-fable-5', 'Fable 5'],
      ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
      ['qwen3-8b', 'qwen3-8b'],
      ['', ''],
    ]) {
      expect(modelName(model)).toBe(want)
    }
  })
})

describe('git', () => {
  let top
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'protocol.file.allow=always']
        .concat('-c', 'commit.gpgsign=false')
        .concat(args),
      { stdio: 'pipe' },
    )
  beforeAll(() => {
    top = realpathSync(mkdtempSync(join(tmpdir(), 'names-git-')))
    for (const name of ['lib', 'app']) {
      git('init', '-q', join(top, name))
      git('-C', join(top, name), 'commit', '-q', '--allow-empty', '-m', 'first')
    }
    git('-C', join(top, 'app'), 'submodule', 'add', '-q', join(top, 'lib'), 'projects/lib')
    git('-C', join(top, 'app'), 'worktree', 'add', '-q', join(top, 'elsewhere'))
    git('-C', join(top, 'app/projects/lib'), 'worktree', 'add', '-q', join(top, 'lib-wt'))
    mkdirSync(join(top, 'app/src'))
  })
  afterAll(() => rmSync(top, { recursive: true, force: true }))

  it('finds the checkout behind a worktree, a folder and a submodule', () => {
    for (const [folder, want] of [
      ['app/src', 'app'],
      ['elsewhere', 'app'],
      ['app/projects/lib', 'app/projects/lib'],
      ['lib-wt', 'app/projects/lib'],
    ]) {
      expect(rootOf(join(top, folder)), folder).toBe(join(top, want))
    }
    for (const folder of [top, join(top, 'gone'), 'relative', '']) {
      expect(rootOf(folder), folder).toBe('')
    }
  })
})
