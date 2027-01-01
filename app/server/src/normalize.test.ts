import { test, expect } from 'vitest'
import { usageOf, normalize } from './normalize'
import { SqliteAdapter } from './storage/sqlite-adapter'

test.each([
  [
    'claude-code',
    {
      input_tokens: 4,
      cache_read_input_tokens: 5,
      cache_creation_input_tokens: 1,
      output_tokens: 2,
    },
  ],
  ['kilo', { input: 5, cache: { read: 5 }, output: 2, total: 12 }],
  ['codex', { input_tokens: 10, cached_input_tokens: 5, output_tokens: 2 }],
  ['copilot', { inputTokens: 10, cacheReadTokens: 5, outputTokens: 2 }],
] as const)('%s counts cache only once', (source, usage) => {
  const u = usageOf(source, { usage, model: 'test' })
  expect(u).toMatchObject({
    input_tokens: 10,
    output_tokens: 2,
    cache_read_tokens: 5,
    total_tokens: 12,
    model: 'test',
    provider: source,
    token_accounting_kind: 'unknown',
  })
  expect(usageOf(source, { usage: u })).toEqual(u)
})

test('only a whole process result establishes the exit status', () => {
  const event = (output: string) =>
    normalize({
      sessionId: 's',
      agentId: 'a',
      agentClass: 'codex',
      hookName: 'PostToolUse',
      payload: { command_output: output },
    })
  const failed = JSON.stringify({
    chunk_id: 'chunk',
    wall_time_seconds: 1,
    exit_code: 2,
    output: 'Missing file',
  })
  expect(event(failed)).toMatchObject({
    hookName: 'PostToolUseFailure',
    payload: { error: 'Missing file' },
  })
  expect(event(failed + '\n' + failed).hookName).toBe('PostToolUse')
})

test('reap idle sessions, ignore stale stops and reconcile late events without implying a parent', async () => {
  const db = new SqliteAdapter(':memory:')
  const now = Date.now()
  const info = { work_context_id: 'app#1' }
  await db.upsertSession('a', null, null, info, now - 8 * 86400000)
  await db.upsertSession('b', null, null, info, now)
  await db.stopSession('b', now - 5000)
  expect(db.reconcileSessions(now)).toBe(1)
  expect(await db.getSessionRow('b')).toMatchObject({
    stopped_at: null,
    parent_session_id: null,
    work_context_id: 'app#1',
  })
  await db.upsertSession('a', null, null, { ...info, parent_session_id: 'b' }, now)
  db.reconcileSessions(now)
  expect(await db.getSessionRow('a')).toMatchObject({ stopped_at: null, parent_session_id: 'b' })
  db.close()
})

test('Ollama inference has local usage only when counters were supplied', () => {
  const event = (payload: Record<string, unknown>) =>
    normalize({
      sessionId: 's',
      agentId: 'a',
      agentClass: 'ollama',
      hookName: 'Inference',
      payload,
    })
  expect(event({}).payload.usage).toBeUndefined()
  expect(
    event({
      model: 'qwen3-8b-cc',
      usage: { input_tokens: 23, output_tokens: 2 },
      token_accounting_kind: 'local-gpu',
    }).payload.usage,
  ).toMatchObject({
    total_tokens: 25,
    provider: 'ollama',
    cache_read_tokens: null,
    token_accounting_kind: 'local-gpu',
  })
})
