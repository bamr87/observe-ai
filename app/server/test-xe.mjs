// Run in a disposable container with an empty tmpfs on /data.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, mkdirSync } from 'node:fs'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { ControlDb } from './src/platform/control-db.ts'

const file = '/data/tenants/default/observe.db'
assert(!existsSync('/data/control.db') && !existsSync(file), 'requires empty /data')
mkdirSync('/data/tenants/default', { recursive: true })
const control = new ControlDb('/data/control.db')
control.createTenant({ id: 'default' })
new Database(file).close()
const run = (name, input) =>
  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      readFileSync('../collectors/xe/' + name + '.mjs', 'utf8'),
    ],
    { input },
  )
const timestamp = Date.now() - 10 * 86400000
const row = {
  agentClass: 'codex',
  sessionId: 's',
  agentId: 'a',
  hookName: 'AgentUsage',
  timestamp,
  cwd: '/work/app',
  _meta: {
    project: { slug: 'app' },
    session: {
      transcriptPath: '/logs/s.jsonl',
      startCwd: '/work/app',
      metadata: { work_context_id: 'app' },
    },
    agent: { name: 'Worker', description: 'test worker', type: 'test' },
  },
  payload: {
    source: 'codex',
    source_id: 'ref-1',
    usage: { input_tokens: 20, cached_input_tokens: 15, output_tokens: 3 },
  },
}
const lines = [
  row,
  row,
  { ...row, _meta: { ...row._meta, agent: { name: 'Renamed' } } },
  { ...row, hookName: 'PostToolUseFailure', payload: { source_id: '42' } },
]
  .map((r) => JSON.stringify(r))
  .join('\n')
run('migrate', lines)
const db = new Database(file)
assert.equal(db.prepare('select count(*) n from events').get().n, 2)
assert.equal(db.prepare('select name from agents').get().name, 'Worker')
assert.equal(
  db.prepare('select transcript_path from sessions').get().transcript_path,
  '/logs/s.jsonl',
)
assert.equal(db.prepare('select cwd from events').get().cwd, '/work/app')
db.exec(
  'update sessions set start_cwd=null,stopped_at=null,metadata=null; update events set cwd=null; update agents set name=null',
)
const facts = JSON.stringify({
  sessions: { s: { cwd: '/work/app' } },
  agents: {},
  usage: {},
  errors: { 's:42': 'denied password=hiddenExample' },
})
run('repair', facts)
const before = db.prepare('select * from events order by id').all()
run('repair', facts)
assert.deepEqual(db.prepare('select * from events order by id').all(), before)
assert.equal(db.prepare('select stopped_at from sessions').get().stopped_at, timestamp)
assert.equal(before[1].cwd, '/work/app')
assert.equal(JSON.parse(before[0].payload).usage.total_tokens, 23)
assert(!before[1].payload.includes('hiddenExample'))
assert(JSON.parse(before[1].payload).masked_fields.includes('error'))
assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
console.log('PASS migration, deduplication, redacted backfill, usage, idle timeout and replay')

// Exercise the same eval entry point, socket and local-only routes as review.py.
const { spawn } = await import('node:child_process')
const { once } = await import('node:events')
const { Hono } = await import('hono')
const { createInterface } = await import('node:readline')
const { default: routes, reviewIncoming } = await import('./src/routes/review.ts')
const app = new Hono()
app.use('*', async (c, next) => {
  c.set('tenant', { settings: { content: 'redacted' } })
  c.set('dbPath', file)
  c.set('viaCookie', true)
  c.set('principal', { tenantId: 'default', name: 'codex-local-viewer', role: 'viewer' })
  await next()
})
app.route('/api', routes)
const request = (path, data, site = 'same-origin') =>
  app.request('/api/review' + path, {
    headers: {
      host: '127.0.0.1:4990',
      'sec-fetch-site': site,
      'x-observe-review': 'local',
      'content-type': 'application/json',
    },
    method: data ? 'POST' : 'GET',
    body: data ? JSON.stringify(data) : undefined,
  })
const worker = spawn(
  process.execPath,
  ['--input-type=module', '-e', readFileSync('../collectors/xe/review.mjs', 'utf8')],
  { stdio: ['pipe', 'pipe', 'inherit'] },
)
const exit = once(worker, 'exit')
try {
  const lines = createInterface({ input: worker.stdout })
  const ready = once(lines, 'line')
  worker.stdin.write('{}\n')
  await Promise.race([
    ready,
    exit.then(() => {
      throw Error('Review worker exited during startup')
    }),
  ])
  const id = before[1].id
  const value = 'qa-review@example.invalid'
  reviewIncoming(id, { error: value })
  const list = async () => await (await request('?list=1')).json()
  let data = await list()
  for (let i = 0; !data.matched && i < 10; i++) data = await list()
  const finding = data.findings.find((f) => f.kind === 'value')
  assert(finding)
  assert(!JSON.stringify(data).includes(value))
  const details = await (await request('?id=' + id + '&finding=' + finding.id)).json()
  assert.equal(details.matches[id].values.error, value)
  assert.deepEqual(details.matches[id].ranges.error, [[0, value.length]])
  const change = { id: finding.id, status: 'reviewed', lastId: id }
  assert.equal((await request('/decision', change, 'cross-site')).status, 403)
  assert.equal((await request('/decision', { ...change, status: 'invalid' })).status, 400)
  assert.equal((await request('/decision', { ...change, lastId: id + 1 })).status, 409)
  assert.equal((await request('/decision', change)).status, 200)
  assert.equal((await list()).findings.find((f) => f.id === finding.id).status, 'reviewed')
  assert.equal((await request('/download', { ids: [id] }, 'cross-site')).status, 403)
  assert.equal((await request('/download', { ids: [id] })).status, 200)
  assert((await list()).entries.find((e) => e.id === id).exportedAt > 0)
  assert(!readFileSync('/data/tenants/default/review-decisions.json', 'utf8').includes(value))
  assert.deepEqual(db.prepare('select * from events order by id').all(), before)
  console.log('PASS local review access, grouping, detail offsets, decisions and download notices')
} finally {
  worker.stdin.end()
  await exit
}
