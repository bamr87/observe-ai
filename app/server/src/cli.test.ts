import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Database from 'better-sqlite3'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteAdapter } from './storage/sqlite-adapter'

let dir: string
let cli: (...argv: string[]) => Promise<string>

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'observe-ai-cli-'))
  process.env.OBSERVE_AI_DATA_DIR = join(dir, 'data')
  vi.resetModules()
  const { main } = await import('./cli')
  cli = async (...argv) => {
    const out: string[] = []
    await main(argv, (line) => out.push(line))
    return out.join('\n')
  }
})
afterEach(() => {
  delete process.env.OBSERVE_AI_DATA_DIR
  rmSync(dir, { recursive: true, force: true })
})

test('tenants and tokens, from creation to deletion', async () => {
  await cli('tenant', 'create', 'acme', '--name', 'Acme Ltd')
  expect(await cli('tenant', 'list')).toContain('acme\tactive\t0 bytes\tAcme Ltd')
  const token = await cli('token', 'create', '--tenant', 'acme', '--role', 'ingest', '--name', 'ci')
  expect(token).toMatch(/^oai_/)
  const id = token.split('_')[1]
  expect(await cli('token', 'list', '--tenant', 'acme')).toContain(`${id}\tingest\tactive`)
  await cli('token', 'revoke', id, '--tenant', 'acme')
  expect(await cli('token', 'list', '--tenant', 'acme')).toContain('revoked')
  await expect(cli('tenant', 'delete', 'acme')).rejects.toThrow('--yes')
  await cli('tenant', 'delete', 'acme', '--yes')
  expect(await cli('tenant', 'list')).toBe('')
})

test('a tenant role needs a tenant', async () => {
  await expect(cli('token', 'create', '--role', 'admin', '--name', 'x')).rejects.toThrow('--tenant')
  expect(await cli('token', 'create', '--role', 'monitor', '--name', 'prometheus')).toMatch(/^oai_/)
})

test('import copies an upstream database, masks it, and leaves the original alone', async () => {
  const secret = `ghp_${'a1'.repeat(18)}`
  const source = join(dir, 'upstream.db')
  const old = new SqliteAdapter(source)
  const project = await old.createProject('app', 'App')
  await old.upsertSession('s1', project, `slug ${secret}`, { k: secret }, 1000, null, null)
  await old.upsertAgent('s1', 's1', null, 'main', `about ${secret}`, null, 'claude-code')
  for (let i = 0; i < 1200; i++) {
    await old.insertEvent({
      agentId: 's1',
      sessionId: 's1',
      hookName: 'PostToolUse',
      timestamp: 1000 + i,
      payload: { i, out: `value ${secret}` },
    })
  }
  old['db'].pragma('wal_checkpoint(TRUNCATE)')
  const hash = () => createHash('sha256').update(readFileSync(source)).digest('hex')
  const before = hash()

  await cli('tenant', 'create', 'acme')
  expect(await cli('import', source, '--tenant', 'acme')).toContain('1 sessions and 1200 events')
  expect(hash()).toBe(before)
  old.close()

  const file = join(dir, 'data/tenants/acme/observe.db')
  expect(readFileSync(file).includes(secret)).toBe(false)
  const db = new Database(file, { readonly: true })
  expect(db.prepare('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 1200 })
  expect(db.pragma('auto_vacuum', { simple: true })).toBe(2)
  db.close()
  await expect(cli('import', source, '--tenant', 'acme')).rejects.toThrow('already has 1200 events')

  const to = join(dir, 'backup')
  expect(await cli('backup', to)).toContain('1 tenants')
  expect(existsSync(join(to, 'tenants/acme/observe.db'))).toBe(true)
  await expect(cli('backup', to)).rejects.toThrow('already holds a backup')
})

test('import takes the rows of a file and none of its code', async () => {
  const source = join(dir, 'hostile.db')
  const old = new SqliteAdapter(source)
  await old.upsertSession('s1', null, null, null, 1000)
  await old.upsertAgent('s1', 's1', null, null, null)
  await old.insertEvent({
    agentId: 's1',
    sessionId: 's1',
    hookName: 'Stop',
    timestamp: 1000,
    payload: { n: 1 },
  })
  old['db'].exec(`
    CREATE TRIGGER wipe AFTER DELETE ON events BEGIN DELETE FROM sessions; END;
    CREATE TRIGGER "x"" y" AFTER UPDATE ON events BEGIN DELETE FROM agents; END;
    CREATE VIEW peek AS SELECT * FROM events;
    CREATE TABLE extra (a);
  `)
  old['db'].pragma('foreign_keys = OFF')
  old['db'].exec(
    "INSERT INTO events (agent_id, session_id, hook_name, timestamp, created_at, payload) SELECT agent_id, 'gone', hook_name, 1, 1, '{}' FROM events",
  )
  old.close()
  await cli('tenant', 'create', 'acme')
  expect(await cli('import', source, '--tenant', 'acme')).toContain('1 sessions and 1 events')

  const names = (path: string) => {
    const db = new Database(path, { readonly: true })
    const all = db.prepare('SELECT name FROM sqlite_master ORDER BY name').pluck().all()
    db.close()
    return all
  }
  const clean = join(dir, 'clean.db')
  new SqliteAdapter(clean).close()
  const tenantDir = join(dir, 'data/tenants/acme')
  expect(names(join(tenantDir, 'observe.db'))).toEqual(names(clean))
  expect(readdirSync(tenantDir).filter((f) => /import|incoming/.test(f))).toEqual([])
})

test('a file that is not an observe database is refused, and nothing is left behind', async () => {
  await cli('tenant', 'create', 'acme')
  const other = join(dir, 'other.db')
  new Database(other).exec('CREATE TABLE x (a)').close()
  await expect(cli('import', other, '--tenant', 'acme')).rejects.toThrow('not an Agents Observe')
  expect(existsSync(join(dir, 'data/tenants/acme/observe.db'))).toBe(false)
  expect(existsSync(join(dir, 'data/tenants/acme/observe.db.importing'))).toBe(false)
})
