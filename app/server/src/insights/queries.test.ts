// The seven questions, asked of a store in memory and through the routes.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { TranscriptStatsV2 } from '../transcript-parser'
import type { SqliteAdapter } from '../storage/sqlite-adapter'
import {
  addSession,
  agentRow,
  ANSWERED,
  ASKING,
  BOT,
  BUSY,
  HOUR,
  IDLE,
  MAC,
  NOW,
  OLD,
  pre,
  promptRow,
  seeded,
  SETTINGS,
  stats,
  tell,
  TOKEN,
  transcripts,
} from './fixtures'

const parsed = vi.hoisted(() => {
  process.env.OBSERVE_AI_TIMEZONE = 'America/Denver'
  process.env.OBSERVE_AI_HOST_NAME = 'xe'
  return { stats: {} as Record<string, TranscriptStatsV2>, calls: 0 }
})
vi.mock('../services/session-transcript', () => ({
  findTranscript: async (store: SqliteAdapter, _settings: unknown, id: string) => {
    if (!(await store.getSessionTranscriptPath(id))) return 'no_transcript'
    return parsed.stats[id] ? { path: id, size: 1, mtimeMs: 1 } : 'file_not_found'
  },
}))
vi.mock('../transcript-parser', () => ({
  parseSessionTranscripts: async (id: string) => {
    parsed.calls++
    return parsed.stats[id]
  },
}))

import * as insights from './queries'
import { iso } from './when'

let store: SqliteAdapter
let scope: insights.Scope

beforeEach(async () => {
  parsed.stats = transcripts()
  parsed.calls = 0
  store = await seeded()
  scope = { store, settings: SETTINGS, now: NOW }
})
afterEach(() => store.close())

const ALL: insights.SessionsQuery = {
  window: '24h',
  project: '',
  host: '',
  agentClass: '',
  state: '',
  limit: 100,
  timeline: false,
}
const list = (over: Partial<insights.SessionsQuery> = {}) =>
  insights.sessions(scope, { ...ALL, ...over })
const rowsById = async (): Promise<Record<string, any>> =>
  Object.fromEntries((await list()).sessions.map((r) => [r.id, r]))
const detail = (session: string, include = 'summary'): Promise<any> =>
  insights.session(scope, { session, include })
const PAGE = { since: '', hook: '', search: '', limit: 50, offset: 0 }
const timeline = (session: string, over: Partial<insights.EventsQuery> = {}) =>
  insights.events(scope, { ...PAGE, session, ...over })
const summary = (groupBy = 'project', window = '24h', timeline = false): Promise<any> =>
  insights.summary(scope, { window, groupBy, timeline })
const metadataOnly = () => {
  scope = { ...scope, settings: { ...SETTINGS, content: 'metadata' } }
}
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

describe('status and lists', () => {
  test('status counts the store', async () => {
    expect(await insights.status(scope)).toMatchObject({
      available: true,
      ok: true,
      projects: 2,
      sessions: 7,
      events: 36,
      stale: false,
      newest_event_age_s: 5,
      as_of: '2026-12-25T13:37:00-07:00',
    })
  })

  test('sessions that need a person come first', async () => {
    const doc = await list()
    expect(doc.sessions.map((r) => [r.id, r.state])).toEqual([
      [ASKING, 'needs_you'],
      [BUSY, 'working'],
      [ANSWERED, 'working'],
      [MAC, 'waiting'],
      [IDLE, 'waiting'],
      [BOT, 'idle'],
      [OLD, 'idle'],
    ])
    const two = await list({ limit: 2 })
    expect([two.count, two.truncated]).toEqual([2, true])
  })

  test('a list can be narrowed', async () => {
    const ids = async (over: Partial<insights.SessionsQuery>) =>
      (await list(over)).sessions.map((r) => r.id)
    expect(await ids({ host: 'mac' })).toEqual([MAC])
    expect(await ids({ project: 'grok-bot' })).toEqual([BOT])
    expect(await ids({ agentClass: 'grok-bot' })).toEqual([BOT])
    expect(await ids({ state: 'needs you' })).toEqual([ASKING])
    expect(await ids({ window: '1h' })).not.toContain(OLD)
    await expect(list({ host: 'moon' })).rejects.toThrow('host must be one of xe, mac')
    await expect(list({ state: 'lost' })).rejects.toThrow('state must be one of')
    await expect(list({ window: '31d' })).rejects.toThrow('at most 30 days')
  })

  test('a row says what the session is and what it cost', async () => {
    const row = (await rowsById())[BUSY]
    expect(row).toMatchObject({
      slug: 'main:bbbbbbbb:claude',
      title: 'fix the adapter', // and not the harness's own <task-notification>
      model: 'claude-opus-5-6', // the one that cost the most
      repo: 'search',
      branch: 'feat/x',
      host: 'xe',
      runtime: 'Claude Code',
      subagent_count: 1,
      duration_s: 3595,
      tokens: 41_310,
      cost_usd: 22.63,
      input_tokens: 41_000,
      output_tokens: 310,
      usage_available: true,
      prompts: 2,
      transcript_prompts: 4,
      tool_calls: 5,
      failures: 1,
      denials: 1,
      files_edited: null,
      commits: null,
      doing: 'Bash: sleep 9',
      url: `#/hub/${BUSY}`,
    })
    expect(row.models).toEqual(['claude-haiku-5-5', 'claude-opus-5-6'])
  })

  test('an unreadable transcript is null with a reason, never zero', async () => {
    const rows = await rowsById()
    for (const [id, why] of [
      [MAC, 'transcript file not found'],
      [BOT, 'no transcript path for session'],
    ]) {
      expect(rows[id]).toMatchObject({
        usage_available: false,
        tokens: null,
        cost_usd: null,
        usage_reason: why,
      })
      expect(rows[id]).not.toHaveProperty('input_tokens')
    }
  })

  test('lanes are asked for, and count each prompt and call once', async () => {
    expect((await list()).sessions[0]).not.toHaveProperty('lane')
    const doc: any = await list({ timeline: true })
    expect(doc.timeline.bucket_s).toBe(1800)
    const lanes = Object.fromEntries(doc.sessions.map((r: any) => [r.id, r.lane]))
    const last = doc.timeline.buckets - 1
    for (const lane of Object.values<any>(lanes)) expect(lane.steps.length).toBe(last + 1)
    expect(sum(lanes[BUSY].steps)).toBe(7)
    expect(sum(lanes[OLD].steps)).toBe(0) // yesterday's are outside the window
    expect(lanes[ASKING].asked).toContain(last) // still open
    expect(lanes[BUSY].asked).toEqual([])
  })
})

describe('one session', () => {
  test('it is found by its id or by the start of it', async () => {
    expect((await detail(BUSY.slice(0, 8))).session.id).toBe(BUSY)
    await expect(detail('nope')).rejects.toMatchObject({ code: 'NO_SESSION' })
    await addSession(store, BUSY.replace(/4$/, '5'), [[1, 'Stop', {}]])
    await expect(detail(BUSY.slice(0, 8))).rejects.toThrow('2 sessions start with')
    expect((await detail(BUSY)).session.id).toBe(BUSY) // the whole id is never ambiguous
    await expect(detail(BUSY, 'summary,secrets')).rejects.toThrow('include must be one of')
  })

  test('usage gives the totals, each model and each prompt', async () => {
    const { usage } = await detail(BUSY, 'usage')
    expect(usage).toMatchObject({
      input_tokens: 41_000,
      output_tokens: 310,
      cost_usd: 22.63,
      duration_s: 895,
      prompts_omitted: 0,
    })
    expect(usage.models.map((m: any) => m.cost_usd)).toEqual([0.63, 22])
    const [first, second, third] = usage.prompts
    expect(first).toMatchObject({
      prompt_id: 'p1',
      time: iso(NOW - 600_000),
      input_tokens: 40_500,
      cache_read_tokens: 39_799,
      cache_write_tokens: 700,
      cost_usd: 22,
      duration_s: 500,
      tool_calls: 4,
    })
    expect([second.cost_usd, second.duration_s]).toEqual([0.63, null])
    expect([third.cost_usd, third.models]).toEqual([0, []]) // it started no model call
  })

  test("a prompt's text is masked and cut", async () => {
    const { usage } = await detail(BUSY, 'usage')
    expect(usage.prompts[0].text).toMatch(/^use \[redacted:github-token\]: fix it/)
    expect(usage.prompts[0].text.length).toBeLessThanOrEqual(80)
  })

  test('a long session keeps its newest prompts', async () => {
    const many = Array.from({ length: 130 }, (_, n) => promptRow({ promptId: `p${n}` }))
    parsed.stats[IDLE] = stats(1, [['m', 1, 1, 1]], many)
    const { usage } = await detail(IDLE, 'usage')
    expect([usage.prompts.length, usage.prompts_omitted]).toEqual([100, 30])
    expect(usage.prompts.at(-1).prompt_id).toBe('p129')
  })

  test('without a transcript the figures are null', async () => {
    const doc = await detail(MAC, 'usage,subagents')
    expect(doc.usage).toEqual({
      usage_available: false,
      token_accounting_kind: 'unknown',
      reason: 'transcript file not found',
      input_tokens: null,
      output_tokens: null,
      total_tokens: null,
      cost_usd: null,
      prompts: null,
    })
    expect(doc.delegation).toEqual({ subagents: null, cost_usd: null, share_of_cost: null })
  })

  test('a cost that cannot be worked out is null, not free', async () => {
    parsed.stats[BUSY] = stats(
      null,
      [['new-model', 10, 1, null]],
      [promptRow({ costCents: null })],
      [agentRow({ agentId: 'sub1', costCents: null, requests: 0 })],
    )
    const doc = await detail(BUSY, 'usage,subagents')
    expect(doc.session).toMatchObject({ usage_available: true, tokens: 11, cost_usd: null })
    expect(doc.usage.prompts[0].cost_usd).toBeNull()
    const sub = doc.subagents.find((a: any) => a.id === 'sub1')
    // What it spent is unknown, but the one call its own events show still counts.
    expect(sub).toMatchObject({ usage_available: false, input_tokens: null, tool_calls: 1 })
    expect(doc.delegation).toEqual({ subagents: 1, cost_usd: null, share_of_cost: null })
    const total = await summary('model')
    expect(total.cost_usd).toBe(4)
    expect(total.coverage).toContain('cost omits 1 session(s)')
  })

  test('the agents of a session, in tree order, add up to it', async () => {
    await store.upsertAgent('sub2', BUSY, null, 'watcher', 'Watch it', 'monitor', 'claude-code')
    await tell(store, BUSY, [
      [250_000, 'SubagentStop', { last_assistant_message: 'All\n\ngood.' }, 'sub2'],
    ])
    const doc = await detail(BUSY, 'subagents')
    expect(doc.subagents.map((a: any) => a.id)).toEqual([BUSY, 'sub1', 'sub2', 'sub9'])
    const [main, sub1, sub2, sub9] = doc.subagents
    expect(sub1).toEqual({
      ...{ id: 'sub1', main: false, stored: true, name: null, description: 'Find the adapter' },
      ...{ agent_type: 'Explore', agent_class: 'claude-code', model: 'claude-haiku-5-5' },
      ...{ usage_available: true, input_tokens: 1000, output_tokens: 10, cache_read_tokens: 999 },
      ...{ cache_write_tokens: 0, cost_usd: 0.63, duration_s: 200, tool_calls: 1, failures: 0 },
      ...{ started_at: iso(NOW - 300_000), ended_at: null, last_message: null },
      ...{ parent: null, depth: 1 },
      with_children: { subagents: 0, tool_calls: 1, cost_usd: 0.63 },
    })
    expect(sub2).toMatchObject({ name: 'watcher', cost_usd: null, last_message: 'All good.' })
    expect(sub9).toMatchObject({ stored: false, cost_usd: 5 })
    expect(main).toMatchObject({ main: true, cost_usd: 17 })
    expect(main.with_children).toMatchObject({ tool_calls: 5, cost_usd: 22.63 })
    expect(doc.delegation).toEqual({ subagents: 2, cost_usd: 5.63, share_of_cost: 0.249 })
  })

  test('failures say what was tried and why it stopped', async () => {
    const { failures } = await detail(BUSY, 'failures')
    expect(failures).toMatchObject([
      { tool: 'Bash', action: 'false', cause: 'exit 1', result: 'exit 1', status: 'failed' },
      { tool: 'Write', action: '', cause: 'no', result: '', status: '' },
    ])
  })

  test('prompts, tools, compactions and links', async () => {
    const doc = await detail(BUSY, 'prompts,tools,compactions,links')
    expect(doc.prompts.map((p: any) => p.what)[1]).toBe('fix the adapter')
    expect(doc.tools).toEqual({ Bash: 4, Read: 1 })
    expect(doc.compactions).toMatchObject([
      { trigger: 'auto', started_at: iso(NOW - 450_000), finished_at: iso(NOW - 440_000) },
      { trigger: 'manual', finished_at: null },
    ])
    expect(doc.session.compactions).toBe(1)
    expect(doc.links).toEqual({ refs: [], refs_omitted: 0 })
    expect(await detail(BUSY)).not.toHaveProperty('links')
  })
})

describe('the timeline of a session', () => {
  test('a call has its outcome, even when that is on the next page', async () => {
    const doc = await timeline(ASKING, { limit: 2 })
    expect(doc).toMatchObject({ count: 2, matched: 4, next_offset: 2 })
    expect(doc.events[1]).toMatchObject({
      hook: 'PreToolUse',
      status: 'ok',
      result: 'ok',
      seconds: 1,
      time: iso(NOW - 40_000),
    })
  })

  test('it can be narrowed by hook, text, time and event', async () => {
    const matched = async (over: Partial<insights.EventsQuery>) =>
      (await timeline(BUSY, over)).matched
    expect(await matched({ hook: 'PreToolUse' })).toBe(5)
    expect(await matched({ search: '"TOOL_NAME": "read"' })).toBe(2)
    expect(await matched({ since: '5m' })).toBe(4)
    const { events } = await timeline(BUSY)
    expect(await matched({ since: String(events.at(-1)!.id - 1) })).toBe(1)
  })

  test('a running call has its age, and a lost one none', async () => {
    expect((await timeline(BUSY)).events.at(-1)).toMatchObject({ status: 'running', seconds: 5 })
    const lost = (await timeline(OLD)).events.find((e) => e.what === 'lost')
    expect(lost).toMatchObject({ status: 'orphaned', seconds: null })
  })
})

describe('who waits', () => {
  test('only an open ask is waiting; the rest is a flag left behind', async () => {
    const doc = await insights.waiting(scope, { window: '24h' })
    expect(doc.waiting).toMatchObject([
      { id: ASKING, waiting_s: 10, message: 'notification: need approval for the notes' },
    ])
    const stale = Object.fromEntries(doc.stale_pending.map((r) => [r.id, r]))
    expect(Object.keys(stale).sort()).toEqual([MAC, IDLE, OLD].sort())
    expect(stale[OLD].reason).toContain('12 h')
    expect(stale[OLD].waiting_s).toBe((25 * HOUR) / 1000)
    expect(stale[IDLE].reason).toContain('asks for nothing')
  })

  test('a flag older than the window is stale too', async () => {
    const other = '99999999-1111-2222-3333-444444444444'
    await addSession(store, other, [[40 * HOUR, 'PermissionRequest', { tool_name: 'Bash' }]])
    store['db']
      .prepare('UPDATE sessions SET last_activity = ? WHERE id = ?')
      .run(NOW - 40 * HOUR, other)
    await store.startSessionNotification(other, NOW - 40 * HOUR)
    const doc = await insights.waiting(scope, { window: '24h' })
    const row = doc.stale_pending.find((r) => r.id === other)
    expect(row?.reason).toBe('pending notification older than the window')
  })
})

describe('the summary of a window', () => {
  test('by tool, each tool counts alone', async () => {
    const doc = await summary('tool')
    expect(doc.groups.Bash).toEqual({ sessions: 2, tool_calls: 5, failures: 1, denials: 0 })
    expect(doc.groups.Write).toEqual({ sessions: 1, tool_calls: 0, failures: 0, denials: 1 })
    for (const column of ['tool_calls', 'failures', 'denials']) {
      expect(sum(Object.values<any>(doc.groups).map((g) => g[column]))).toBe(doc[column])
    }
    expect(sum(Object.values(doc.failures_by_tool))).toBe(doc.failures)
  })

  test('every other grouping adds up to the total', async () => {
    for (const by of insights.GROUP_BY.filter((g) => g !== 'tool')) {
      const doc = await summary(by, '24h', true)
      expect([doc.cost_usd, doc.tokens, doc.transcripts_missing]).toEqual([26.63, 43_330, 2])
      const groups = Object.values<any>(doc.groups)
      for (const column of ['sessions', 'prompts', 'tool_calls', 'working', 'tokens', 'cost_usd']) {
        expect(sum(groups.map((g) => g[column])), `${by} ${column}`).toBeCloseTo(doc[column], 2)
      }
      expect(sum(groups.flatMap((g) => g.steps ?? []))).toBe(doc.prompts + doc.tool_calls)
    }
    expect(Object.keys((await summary('repo')).groups).sort()).toEqual([
      'grok-bot',
      'hub',
      'search',
    ])
    const models = (await summary('model')).groups
    // Each model has what it spent; the session counts for the one that led it.
    expect(models['claude-haiku-5-5']).toMatchObject({ cost_usd: 0.63, sessions: 0 })
    expect(models['claude-opus-5-6']).toMatchObject({ cost_usd: 26, sessions: 5 })
  })

  test('causes name the last session they happened in', async () => {
    const { causes } = await summary()
    expect(causes).toMatchObject([
      { tool: 'Bash', kind: 'failure', cause: 'exit 1', count: 1, url: `#/hub/${BUSY}` },
      { tool: 'Write', kind: 'denial', cause: 'no', count: 1, sessions: 1 },
    ])
  })

  test('days split by group, and what went to subagents', async () => {
    for (const [by, split] of [
      ['repo', 'repo'],
      ['tool', 'model'],
    ]) {
      const doc = await summary(by, '7d')
      expect(doc.days_split_by).toBe(split)
      expect(sum(doc.days.map((d: any) => d.cost_usd))).toBeCloseTo(22.63, 2)
      for (const day of doc.days) {
        expect(sum(Object.values(day.groups))).toBeCloseTo(day.cost_usd, 2)
      }
    }
    const { delegation } = await summary('repo', '7d')
    expect(delegation).toMatchObject({ sessions: 1, subagents: 2, cost_usd: 5.63 })
    expect(delegation.top[0]).toMatchObject({
      id: BUSY,
      title: 'fix the adapter',
      repo: 'search',
      session_cost_usd: 22.63,
      url: `#/hub/${BUSY}`,
    })
  })
})

describe('the flow of a window', () => {
  test('time is split between working, waiting and idle', async () => {
    const doc = await insights.flow(scope, { window: '24h' })
    const rows = Object.fromEntries(doc.by_session.map((r) => [r.id, r]))
    expect(rows[ANSWERED]).toMatchObject({ waiting_s: 600, working_s: 100 }) // one wait, not two
    expect(rows[IDLE]).toMatchObject({ working_s: 200, idle_s: 200 })
    expect(rows[BOT]).toMatchObject({ working_s: 0, waiting_s: 0, idle_s: 0 })
    expect(rows[OLD].waiting_s).toBe(0) // abandoned, not waiting for a day
    expect(doc.waits.count).toBe(2)
    expect(doc.needs_you_count).toBe(1)
    expect(doc.needs_you[0]).toMatchObject({ id: ASKING, waiting_s: 10 })
    expect(doc.slow_tools[0]).toEqual({
      tool: 'Bash',
      calls: 4,
      p50_ms: 200,
      p95_ms: 9000,
      max_ms: 9000,
      total_s: 10.2,
    })
  })

  test('a lost outcome is not working time', async () => {
    const doc = await insights.flow(scope, { window: '7d' })
    const old = doc.by_session.find((r) => r.id === OLD)
    expect(old).toMatchObject({ idle_s: 4 * 3600, working_s: 3600 })
    expect(doc.orphaned_tool_calls).toBe(1)
  })
})

describe('without text', () => {
  test('nothing that was said is shown, and the figures stay', async () => {
    metadataOnly()
    const everything = insights.INCLUDE.join(',')
    const docs: any[] = [
      await list({ timeline: true }),
      await detail(BUSY, everything),
      await detail(ASKING, everything),
      await timeline(BUSY),
      await insights.waiting(scope, { window: '7d' }),
      await insights.flow(scope, { window: '7d' }),
      await summary('repo', '7d'),
    ]
    const said = JSON.stringify(docs)
    for (const words of ['adapter', 'notes', 'sleep', 'exit 1', 'Before the hooks', TOKEN]) {
      expect(said, words).not.toContain(words)
    }
    expect((await rowsById())[BUSY]).toMatchObject({ title: 'search@feat/x', doing: 'PreToolUse' })
    expect(docs[1].usage.prompts[0]).toMatchObject({ text: '', cost_usd: 22 })
    expect((await summary()).causes.map((c: any) => c.cause)).toEqual(['', ''])
  })
})

describe('reading again', () => {
  test('only new events are read, and a deleted or late one is noticed', async () => {
    await detail(ASKING)
    const read = vi.spyOn(store, 'getEventsForSession')
    const rows = async () =>
      (await Promise.all(read.mock.results.map((r) => r.value))).flatMap((page) => page.rows).length
    await detail(ASKING)
    expect(await rows()).toBe(0)

    await tell(store, ASKING, [[2000, 'PreToolUse', pre('Bash', 'n', { command: 'date' })]])
    read.mockClear()
    expect((await detail(ASKING)).session).toMatchObject({ tool_calls: 2, state: 'working' })
    expect(await rows()).toBe(1)

    await tell(store, ASKING, [[45_000, 'UserPromptSubmit', { prompt: 'sent late' }]])
    expect((await detail(ASKING, 'prompts')).prompts.map((p: any) => p.what)).toEqual([
      'publish the notes',
      'sent late',
    ])
    await store.clearSessionEvents(ASKING)
    expect((await detail(ASKING)).session).toMatchObject({ prompts: 0, tool_calls: 0 })
  })

  test('a transcript is parsed again only when the session went on', async () => {
    await detail(IDLE)
    await detail(IDLE)
    expect(parsed.calls).toBe(1)
    await tell(store, IDLE, [[1000, 'Stop', {}]])
    await detail(IDLE)
    expect(parsed.calls).toBe(2)
  })
})
