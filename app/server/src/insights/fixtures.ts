// Sessions for the insights tests, in a store in memory. All times are relative
// to NOW, which the queries get as their clock.

import { SqliteAdapter } from '../storage/sqlite-adapter'
import { DEFAULT_SETTINGS, type TenantSettings } from '../platform/settings'
import type { TranscriptStatsV2 } from '../transcript-parser'
import { Fold } from './fold'

export const NOW = Date.parse('2026-12-25T13:37:00-07:00')
export const HOUR = 3_600_000
// Put together here so that no scanner takes it for a real one.
export const TOKEN = 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0'.repeat(2)

export const ASKING = '656b9c79-aaaa-bbbb-cccc-ddddeeeeffff' // an open ask
export const MAC = 'aaaaaaaa-1111-2222-3333-444444444444' // its transcript is on another machine
export const BUSY = 'bbbbbbbb-1111-2222-3333-444444444444' // tools, a failure, a denial, a subagent, two models
export const BOT = 'cccccccc-1111-2222-3333-444444444444' // a bridge that only sends connection notices
export const IDLE = 'dddddddd-1111-2222-3333-444444444444' // its turn is over and Claude Code said so
export const OLD = 'eeeeeeee-1111-2222-3333-444444444444' // an ask and a running tool from yesterday
export const ANSWERED = 'ffffffff-1111-2222-3333-444444444444' // a question the person answered

export const SETTINGS: TenantSettings = {
  ...DEFAULT_SETTINGS,
  transcripts: true,
  hosts: { mac: '/Users/' },
  repositories: { hub: ['hub-review'] },
}

type Payload = Record<string, any>
/** How long ago, which hook, its payload, and which agent when not the main one. */
export type Told = [ago: number, hook: string, payload: Payload, agent?: string]

export const pre = (tool: string, id: string, input: Payload = {}): Payload => ({
  tool_name: tool,
  tool_use_id: id,
  tool_input: input,
  model: 'claude-opus-5-6',
})
export const post = (tool: string, id: string, ms: number, input: Payload = {}): Payload => ({
  ...pre(tool, id, input),
  tool_response: { stdout: 'ok' },
  duration_ms: ms,
})
export const ASK = {
  tool_name: 'AskUserQuestion',
  tool_input: { questions: [{ question: 'Merge it?' }] },
}
const notice = (message: string, kind?: string) => ({ message, notification_type: kind })

export const EVENTS: Record<string, Told[]> = {
  [ASKING]: [
    [50_000, 'UserPromptSubmit', { prompt: 'publish the  notes' }],
    [40_000, 'PreToolUse', pre('Bash', 't1', { command: 'echo hi' })],
    [39_000, 'PostToolUse', post('Bash', 't1', 900, { command: 'echo hi' })],
    [10_000, 'Notification', { message: 'need approval for the notes' }],
  ],
  [MAC]: [
    [80_000, 'UserPromptSubmit', { prompt: 'hello from the mac' }],
    [20_000, 'Stop', { last_assistant_message: 'done' }],
  ],
  [BUSY]: [
    [900_000, 'UserPromptSubmit', { prompt: '<task-notification>done</task-notification>' }],
    [600_000, 'UserPromptSubmit', { prompt: 'fix the adapter' }],
    [500_000, 'PreToolUse', pre('Bash', 'b1', { command: 'ls' })],
    [490_000, 'PostToolUse', post('Bash', 'b1', 100, { command: 'ls' })],
    [480_000, 'PreToolUse', pre('Bash', 'b2', { command: 'false' })],
    [
      470_000,
      'PostToolUseFailure',
      { ...pre('Bash', 'b2', { command: 'false' }), error: 'exit 1', duration_ms: 9000 },
    ],
    [460_000, 'PreToolUse', pre('Read', 'b3', { file_path: '/x' })],
    [459_000, 'PostToolUse', post('Read', 'b3', 5, { file_path: '/x' })],
    [450_000, 'PreCompact', { trigger: 'auto', custom_instructions: null }],
    [440_000, 'PostCompact', { trigger: 'auto', compact_summary: 'what the person said' }],
    [300_000, 'PreToolUse', pre('Bash', 'b4', { command: 'pwd' }), 'sub1'],
    [299_000, 'PostToolUse', post('Bash', 'b4', 200, { command: 'pwd' }), 'sub1'],
    [
      200_000,
      'PermissionDenied',
      { tool_name: 'Write', tool_use_id: 'b5', tool_input: {}, reason: 'no' },
    ],
    [100_000, 'PreCompact', { source: 'manual' }],
    [5_000, 'PreToolUse', pre('Bash', 'b6', { command: 'sleep 9' })],
  ],
  [BOT]: [
    [30_000, 'Notification', notice('local-exec connected'), 'bot-main'],
    [20_000, 'Notification', notice('local-exec disconnected'), 'bot-main'],
    [5_000, 'Notification', notice('local-exec connected'), 'bot-main'],
  ],
  [IDLE]: [
    [400_000, 'UserPromptSubmit', { prompt: 'review it' }],
    [200_000, 'Stop', { last_assistant_message: 'done' }],
    [140_000, 'Notification', notice('Claude is waiting for your input', 'idle_prompt')],
  ],
  [OLD]: [
    [30 * HOUR, 'UserPromptSubmit', { prompt: 'long ago' }],
    [29 * HOUR, 'PreToolUse', pre('Bash', 'o1', { command: 'lost' })],
    [25 * HOUR, 'PermissionRequest', ASK],
    [25 * HOUR - 6000, 'Notification', notice('Claude needs your permission', 'permission_prompt')],
  ],
  [ANSWERED]: [
    [700_000, 'UserPromptSubmit', { prompt: 'ask me' }],
    [660_000, 'PreToolUse', { ...ASK, tool_use_id: 'a1' }],
    [660_000, 'PermissionRequest', ASK],
    [654_000, 'Notification', notice('Claude needs your permission', 'permission_prompt')],
    [
      60_000,
      'PostToolUse',
      { ...ASK, tool_use_id: 'a1', tool_response: { answers: {} }, duration_ms: 7 },
    ],
  ],
}

export async function tell(store: SqliteAdapter, sessionId: string, told: Told[], cls?: string) {
  for (const [ago, hookName, payload, agentId = sessionId] of told) {
    await store.upsertAgent(agentId, sessionId, null, null, null, null, cls ?? 'claude-code')
    await store.insertEvent({ agentId, sessionId, hookName, timestamp: NOW - ago, payload })
    await store.touchSessionActivity(sessionId, NOW - ago)
  }
}

interface Where {
  project?: string | null
  slug?: string | null
  cwd?: string | null
  transcript?: string | null
  branch?: string
  agentClass?: string
  startedAt?: number
}

export async function addSession(store: SqliteAdapter, id: string, told: Told[], at: Where = {}) {
  const {
    project = 'hub',
    slug = `main:${id.slice(0, 8)}:claude`,
    branch = 'main',
    startedAt = NOW - HOUR,
  } = at
  const { cwd = '/home/u/hub', transcript = '/home/u/.claude/projects/x/s.jsonl' } = at
  const projectId = project ? (await store.findOrCreateProjectBySlug(project)).id : null
  const metadata = branch ? { git: { branch }, permission_mode: 'default' } : {}
  await store.upsertSession(id, projectId, slug, metadata, startedAt, transcript, cwd)
  await tell(store, id, told, at.agentClass)
}

export async function seeded(): Promise<SqliteAdapter> {
  const store = new SqliteAdapter(':memory:')
  await addSession(store, ASKING, EVENTS[ASKING])
  await addSession(store, MAC, EVENTS[MAC], {
    cwd: '/Users/u/hub',
    transcript: '/Users/u/.claude/projects/x/s.jsonl',
    branch: '',
  })
  await addSession(store, BUSY, EVENTS[BUSY], {
    cwd: '/home/u/hub/projects/search',
    branch: 'feat/x',
  })
  await addSession(store, BOT, EVENTS[BOT], {
    slug: 'grok-bot',
    project: 'grok-bot',
    cwd: null,
    transcript: null,
    branch: '',
    agentClass: 'grok-bot',
  })
  await addSession(store, IDLE, EVENTS[IDLE])
  await addSession(store, OLD, EVENTS[OLD], { startedAt: NOW - 30 * HOUR })
  await addSession(store, ANSWERED, EVENTS[ANSWERED])
  // Notices keep a session's activity moving long after its last real event.
  await store.touchSessionActivity(OLD, NOW - 2 * HOUR)
  await store.upsertAgent('sub1', BUSY, BUSY, null, null, null, 'claude-code')
  await store.startSessionNotification(ASKING, NOW - 10_000)
  await store.startSessionNotification(MAC, NOW - 9_000_000)
  await store.startSessionNotification(IDLE, NOW - 140_000)
  return store
}

/** A fold of events that are in no store. */
export function folded(sessionId: string, told: Told[]): Fold {
  const fold = new Fold(sessionId, { details: true, rows: () => true })
  told.forEach(([ago, hook, payload, agent = sessionId], i) =>
    fold.push({ id: i + 1, timestamp: NOW - ago, agent, hook, payload }),
  )
  return fold
}

type Prompt = TranscriptStatsV2['prompts'][number]
type Agent = TranscriptStatsV2['subagents'][number]

const cache = { cacheReadTokens: 0, cacheCreate5mTokens: 0, cacheCreate1hTokens: 0 }
export const promptRow = (over: Partial<Prompt>): Prompt => ({
  promptId: 'p',
  text: '',
  command: null,
  timestamp: NOW - 600_000,
  durationMs: null,
  toolCount: 0,
  requests: 1,
  inputTokens: 0,
  outputTokens: 0,
  ...cache,
  models: [],
  costCents: 0,
  ...over,
})
export const agentRow = (over: Partial<Agent>): Agent => ({
  agentId: 'a',
  agentType: null,
  description: null,
  toolUseId: null,
  originPromptId: null,
  model: '',
  requests: 1,
  inputTokens: 0,
  outputTokens: 0,
  ...cache,
  durationMs: 0,
  toolCount: 0,
  costCents: 0,
  ...over,
})

type Model = [name: string, input: number, output: number, cents: number | null]
export const stats = (
  cents: number | null,
  models: Model[],
  prompts: Prompt[] = [],
  subagents: Agent[] = [],
): TranscriptStatsV2 => ({
  source: 'jsonl',
  summary: {
    totalCalls: 3,
    inputTotal: models.reduce((sum, m) => sum + m[1], 0),
    outputTotal: models.reduce((sum, m) => sum + m[2], 0),
    cacheHitRate: 0.96,
    costTotalCents: cents,
    startedAt: NOW - HOUR,
    durationMs: 895_000,
    toolCalls: 5,
    filesRead: 0,
    filesEdited: 1,
    gitCommits: 0,
    toolStats: [],
    userPrompts: 4,
  },
  byModel: models.map(([model, inputTokens, outputTokens, costCents]) => ({
    model,
    calls: 1,
    inputTokens,
    outputTokens,
    ...cache,
    cacheReadTokens: inputTokens - 1,
    costCents,
  })),
  prompts,
  subagents,
  models: {},
  errors: [],
})

const small = () => stats(100, [['claude-opus-5-6', 500, 5, 100]])
export const transcripts = (): Record<string, TranscriptStatsV2> => ({
  [BUSY]: stats(
    2263,
    [
      ['claude-haiku-5-5', 1000, 10, 63],
      ['claude-opus-5-6', 40_000, 300, 2200],
    ],
    [
      promptRow({
        promptId: 'p1',
        text: `use ${TOKEN}: ${'fix it '.repeat(60)}`,
        models: ['claude-opus-5-6', 'claude-haiku-5-5'],
        costCents: 2200,
        inputTokens: 40_500,
        outputTokens: 305,
        cacheReadTokens: 39_799,
        cacheCreate1hTokens: 700,
        durationMs: 500_000,
        toolCount: 4,
      }),
      promptRow({
        promptId: 'p2',
        text: 'and the docs',
        models: ['claude-opus-5-6'],
        costCents: 63,
        inputTokens: 500,
        outputTokens: 5,
      }),
      promptRow({ promptId: 'p3', text: 'never mind', requests: 0 }),
    ],
    [
      agentRow({
        agentId: 'sub1',
        agentType: 'Explore',
        description: 'Find the adapter',
        toolUseId: 'toolu_1',
        model: 'claude-haiku-5-5',
        costCents: 63,
        inputTokens: 1000,
        outputTokens: 10,
        cacheReadTokens: 999,
        durationMs: 200_000,
        toolCount: 1,
      }),
      agentRow({
        agentId: 'sub9',
        agentType: 'general-purpose',
        description: 'Before the hooks',
        model: 'claude-opus-5-6',
        costCents: 500,
        inputTokens: 9000,
        outputTokens: 90,
        durationMs: 9000,
        toolCount: 7,
      }),
    ],
  ),
  [ASKING]: small(),
  [IDLE]: small(),
  [OLD]: small(),
  [ANSWERED]: small(),
})
