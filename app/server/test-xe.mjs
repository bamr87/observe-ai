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
