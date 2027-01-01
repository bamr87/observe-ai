import assert from 'node:assert/strict'
import { protect } from './src/protected.ts'
import { applyContentMode } from './src/platform/redact.ts'
const clean = (payload) =>
  applyContentMode(protect({ payload, hookName: 'PostToolUse' }), 'redacted').envelope.payload
const sentinel = 'value42Example'
const samples = [
  { prompt: 'My password is ' + sentinel },
  {
    result: '[redacted:protected content]',
    command_output: sentinel,
    command_stderr: sentinel,
    context: { error: sentinel },
  },
  { input: { nested: [{ password: sentinel }] } },
  { result: { apiKey: sentinel, env: { PATH: sentinel } } },
  { prompt: 'Authorization: Bearer ' + sentinel },
  { message: '?token=' + sentinel },
  { command_text: 'cli --password ' + sentinel },
  { command_stderr: 'session_cookie=' + sentinel },
  { result: '-----BEGIN PRIVATE KEY-----' + sentinel },
  { last_assistant_message: sentinel + '@example.net' },
  { input: { type: 'thinking', text: sentinel } },
  { result: { secret: 12345 } },
  { input: 'ghp_' + sentinel.repeat(3) },
]
for (const sample of samples) {
  const safe = clean(sample)
  assert.doesNotMatch(JSON.stringify(safe), /value42Example|12345/)
  assert.deepEqual(safe.masked_fields, Object.keys(sample).sort())
}
const plain = {
  prompt: 'How many tokens?',
  usage: { input_tokens: 42, output_tokens: 7 },
  command_text: 'pwd max_output_tokens:5000',
}
assert.deepEqual(clean(plain), plain)
assert.deepEqual(
  clean({ command_output: '[output omitted for sensitive command]' }).masked_fields,
  ['command_output'],
)
assert.deepEqual(clean({ message: '[redacted:api-key]' }).masked_fields, ['message'])
console.log(
  'PASS: protected fields, credentials, identifiers, existing markers, usage and ordinary text',
)

// Exercise the actual intake and persisted payload in a disposable store.
const { Platform } = await import('./src/platform/platform.ts')
const { createApp } = await import('./src/app.ts')
const platform = new Platform({ dataDir: '/tmp/masking-check' })
try {
  platform.control.createTenant({ id: 'default' })
  const { token } = platform.control.createToken({
    tenantId: 'default',
    role: 'ingest',
    name: 'test-ingest',
  })
  const app = createApp(platform)
  const data = {
    agentClass: 'codex',
    agentId: 'example',
    sessionId: 'example',
    timestamp: Date.now(),
    hookName: 'PostToolUse',
    _meta: { project: { slug: 'sample' } },
    payload: {
      tool_name: 'demo',
      result: { api_key: sentinel },
      context: { email: sentinel + '@example.net' },
      command_output: 'Authorization: Bearer ' + sentinel,
    },
  }
  const send = () =>
    app.request('/api/events', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    })
  assert.equal((await send()).status, 201)
  const { default: Database } = await import('better-sqlite3')
  const db = new Database('/tmp/masking-check/tenants/default/observe.db', { readonly: true })
  const stored = db.prepare('select payload from events').get()
  assert.doesNotMatch(stored.payload, /value42Example/)
  assert.deepEqual(JSON.parse(stored.payload).masked_fields, [
    'command_output',
    'context',
    'result',
  ])
  db.close()
  console.log('PASS: authenticated event storage masks all three fields and labels them')
} finally {
  platform.close()
}
