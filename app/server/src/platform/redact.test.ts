import { describe, expect, test } from 'vitest'
import { applyContentMode, isSecretName, redactText, redactValue } from './redact'
import type { EventEnvelope } from '../types'

const clean = (text: string) => redactText(text, () => {})
const A = (n: number) => 'aB3'.repeat(Math.ceil(n / 3)).slice(0, n)

describe('credentials are masked', () => {
  // Built at run time, so no scanner takes this file for a leak.
  const formats: Record<string, string> = {
    'anthropic-key': `sk-ant-${A(40)}`,
    'api-key': `sk-proj-${A(40)}`,
    'github-token': `ghp_${A(36)}`,
    'gitlab-token': `glpat-${A(20)}`,
    'slack-token': `xoxb-${A(30)}`,
    'aws-key-id': `AKIA${'A1'.repeat(8)}`,
    'google-key': `AIza${A(35)}`,
    'npm-token': `npm_${A(36)}`,
    'hugging-face-token': `hf_${A(34)}`,
    'stripe-key': `sk_live_${A(24)}`,
    'observe-ai-token': `oai_${'a1b2c3'.repeat(2)}_${A(43)}`,
    jwt: `eyJ${A(20)}.${A(30)}.${A(30)}`,
    'private-key': `-----BEGIN RSA PRIVATE KEY-----\n${A(64)}\n-----END RSA PRIVATE KEY-----`,
  }
  test.each(Object.entries(formats))('%s', (kind, secret) => {
    for (const text of [secret, `before ${secret} after`, `{"k":"${secret}"}`]) {
      const out = clean(text)
      expect(out).not.toContain(secret.slice(0, 24))
      expect(out).toContain('[redacted:')
    }
    expect(clean(secret)).toBe(`[redacted:${kind}]`)
  })

  test('a private key cut off by truncation is still masked', () => {
    expect(clean(`x -----BEGIN PRIVATE KEY-----\n${A(500)}`)).toBe('x [redacted:private-key]')
  })

  test.each([
    ['Authorization: Bearer abcdefghijklmnop1234', 'abcdefghijklmnop'],
    ['postgres://app:hunter2@db:5432/x', 'hunter2'],
    ['DATABASE_PASSWORD=correcthorsebattery', 'correcthorse'],
    ['export API_KEY="abcdefghijkl"', 'abcdefghijkl'],
    ['{\\"client_secret\\": \\"zzzzyyyyxxxx\\"}', 'zzzzyyyy'],
    ["password: 'opensesame1'", 'opensesame1'],
  ])('%s', (text, secret) => {
    expect(clean(text)).not.toContain(secret)
  })

  test('a telling field name masks whatever it holds', () => {
    const out = JSON.stringify(
      redactValue(
        { apiKey: 'plain', env: { DB_PASSWORD: 'x', PATH: '/bin' }, cookie: ['a=b'] },
        () => {},
      ),
    )
    expect(out).toBe(
      '{"apiKey":"[redacted:secret]","env":{"DB_PASSWORD":"[redacted:secret]","PATH":"/bin"},"cookie":["[redacted:secret]"]}',
    )
  })
})

describe('ordinary text is left alone', () => {
  test.each([
    'const token = getToken(session)',
    'tokens = tokenizer.encode(text)',
    '"total_tokens": 123456789',
    'max_tokens=100000000',
    'the task-force-of-seventeen-people met',
    'password: process.env.DB_PASSWORD_1',
    'https://example.com/a/b?c=d#e',
    'commit 3f786850e387550fdab836ed7e6dc881de23001b',
    'secret: string; token?: string',
  ])('%s', (text) => {
    expect(clean(text)).toBe(text)
  })

  test('numbers survive under a secret-looking name', () => {
    expect(redactValue({ token: 5, secret: null, tokens: 12 }, () => {})).toEqual({
      token: 5,
      secret: null,
      tokens: 12,
    })
    expect(isSecretName('input_tokens')).toBe(false)
  })
})

test('hostile input is handled in linear time', () => {
  const n = 1_000_000
  const attacks = [
    'sk-'.repeat(n / 3),
    'eyJ'.repeat(n / 3),
    'eyJaaaaaaaa.'.repeat(n / 12),
    '-----BEGIN PRIVATE KEY-----'.repeat(n / 27),
    '-----BEGIN ' + 'A '.repeat(n / 2),
    'password'.repeat(n / 8),
    'password = '.repeat(n / 11),
    '://a:'.repeat(n / 5),
    '://' + 'a'.repeat(n),
    'bearer '.repeat(n / 7),
    'bearer' + ' '.repeat(n),
    'a'.repeat(n),
  ]
  for (const text of attacks) {
    const start = performance.now()
    clean(text)
    expect([text.slice(0, 16), performance.now() - start < 1000]).toEqual([text.slice(0, 16), true])
  }
})

describe('metadata mode', () => {
  const envelope: EventEnvelope = {
    agentClass: 'claude-code',
    sessionId: 's',
    agentId: 'a',
    hookName: 'PostToolUse',
    cwd: '/work',
    payload: {
      tool_name: 'Bash',
      tool_input: { command: 'PRIVATE', cwd: 'PRIVATE', model: 'PRIVATE' },
      tool_response: 'PRIVATE',
      prompt: 'PRIVATE',
      anything_new: ['PRIVATE'],
      duration_ms: 12,
      usage: { input_tokens: 5, note: 'PRIVATE' },
    },
    _meta: {
      session: { slug: 'PRIVATE', transcriptPath: '/t.jsonl', metadata: { a: 'PRIVATE' } },
      agent: { name: 'PRIVATE', description: 'PRIVATE', type: 'Explore' },
      project: { slug: 'app' },
    },
  }
  test('keeps names, counts and ids, and no text', () => {
    const { envelope: out } = applyContentMode(envelope, 'metadata')
    expect(JSON.stringify(out)).not.toContain('PRIVATE')
    expect(out.payload).toMatchObject({
      tool_name: 'Bash',
      duration_ms: 12,
      usage: { input_tokens: 5 },
      prompt: { withheld: true, chars: 9 },
    })
    expect(out._meta).toMatchObject({
      session: { transcriptPath: '/t.jsonl' },
      agent: { type: 'Explore' },
      project: { slug: 'app' },
    })
  })
  test('full mode changes nothing', () => {
    expect(applyContentMode(envelope, 'full').envelope).toBe(envelope)
  })
})

test('a batch keeps the names of its calls and not a second copy of their output', () => {
  const calls = [
    {
      tool_name: 'Read',
      tool_use_id: 't1',
      status: 'success',
      tool_response: { file: 'x'.repeat(9000) },
    },
  ]
  const batch = {
    hookName: 'PostToolBatch',
    payload: { tool_uses: calls },
  } as unknown as EventEnvelope
  const slim = applyContentMode(batch, 'redacted').envelope.payload as any
  expect(slim.tool_uses[0]).toMatchObject({
    tool_name: 'Read',
    tool_use_id: 't1',
    status: 'success',
  })
  expect(slim.tool_uses[0].tool_response).toEqual({ withheld: true, chars: 9011 })
  const single = { ...batch, hookName: 'PostToolUse' }
  expect(applyContentMode(single, 'redacted').envelope.payload).toEqual({ tool_uses: calls })
})
