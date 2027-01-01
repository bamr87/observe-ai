// Machines, through the app that index.ts serves: who may report, what is kept,
// and that a machine is only ever asked for what it declared.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../app'
import { ControlDb } from '../platform/control-db'
import { Platform } from '../platform/platform'
import type { Role } from '../platform/permissions'
import { sweepTenant } from '../platform/retention'
import { ANSWER_TTL_MS, REQUEST_TTL_MS } from './store'

let dir: string
let platform: Platform
let app: ReturnType<typeof createApp>
const t: Record<string, string> = {}

const token = (tenantId: string, role: Role, name = `${tenantId}-${role}`) =>
  platform.control.createToken({ tenantId, role, name })

const call = async (as: string, path: string, body?: unknown, method?: string) => {
  const res = await app.request(`/api${path}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { Authorization: `Bearer ${as}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as any }
}

const NOW = 1_800_000_000_000
const alert = (id: number, over = {}) => ({
  id,
  ts: NOW / 1000 - 60,
  severity: 'high',
  source: 'rule',
  rule: 'unit-failed',
  category: 'service',
  fp: 'abc123',
  key: 'shop.service',
  title: `unit shop.service failed (${id})`,
  detail: { ident: 'systemd', message: 'shop.service: Failed with result exit-code' },
  ...over,
})
const report = (over = {}) => ({
  version: 1,
  machine: 'box',
  sent_at: NOW / 1000,
  every: 30,
  facts: { os: 'Example Linux', kernel: '6.1', cpus: 8, uptime: 100, load: [1, 2, 3] },
  resources: [{ kind: 'memory', name: 'Memory', pct: 50, used: 1, total: 2, level: 0 }],
  checks: [{ check: 'cpu', level: 1, text: 'busy' }],
  jobs: [
    { id: 'user:shop.service', kind: 'service', name: 'shop.service', can: ['restart'] },
    { id: 'container:db', kind: 'container', name: 'db', level: 2, can: [] },
  ],
  alert_verbs: ['ack', 'mute', 'unmute', 'judge'],
  ...over,
})

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  dir = mkdtempSync(join(tmpdir(), 'observe-ai-'))
  platform = new Platform({ dataDir: dir })
  for (const id of ['acme', 'globex']) {
    platform.control.createTenant({ id })
    for (const role of ['admin', 'member', 'viewer', 'ingest', 'machine'] as Role[]) {
      t[`${id}.${role}`] = token(id, role).token
    }
  }
  app = createApp(platform)
})
afterEach(() => {
  platform.close()
  rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const send = (over = {}, as = t['acme.machine']) => call(as, '/machines/report', report(over))
const machine = async () => (await call(t['acme.viewer'], '/machines/box')).body

describe('who may do what', () => {
  test('only a machine token reports, and it can do nothing else', async () => {
    for (const role of ['admin', 'member', 'viewer', 'ingest']) {
      expect((await send({}, t[`acme.${role}`])).status, role).toBe(403)
    }
    expect((await send()).status).toBe(200)
    for (const path of ['/machines', '/machines/box', '/machines/box/alerts', '/projects']) {
      expect((await call(t['acme.machine'], path)).status, path).toBe(403)
    }
    const restart = { job: 'user:shop.service' }
    expect((await call(t['acme.machine'], '/machines/box/jobs/restart', restart)).status).toBe(403)
  })

  test('a machine belongs to its tenant', async () => {
    await send()
    expect((await call(t['globex.admin'], '/machines')).body.machines).toEqual([])
    expect((await call(t['globex.admin'], '/machines/box')).status).toBe(404)
    // The same name elsewhere is another machine.
    expect((await send({}, t['globex.machine'])).status).toBe(200)
  })

  test('jobs are for admins, alerts for members, looking for everyone', async () => {
    await send({ alerts: [alert(1)] })
    const job = { job: 'user:shop.service' }
    expect((await call(t['acme.member'], '/machines/box/jobs/restart', job)).status).toBe(403)
    expect((await call(t['acme.admin'], '/machines/box/jobs/restart', job)).status).toBe(202)
    expect((await call(t['acme.viewer'], '/machines/box/alerts/ack', { ids: [1] })).status).toBe(
      403,
    )
    expect((await call(t['acme.member'], '/machines/box/alerts/ack', { ids: [1] })).status).toBe(
      200,
    )
    expect((await call(t['acme.member'], '/machines/box', undefined, 'DELETE')).status).toBe(403)
    expect((await call(t['acme.admin'], '/machines/box', undefined, 'DELETE')).status).toBe(200)
  })

  test('one token speaks for one machine', async () => {
    await send()
    const other = token('acme', 'machine', 'other')
    expect((await send({}, other.token)).body.error.code).toBe('OTHER_TOKEN')
    expect((await send({ machine: 'box2' })).body.error.code).toBe('TOKEN_IN_USE')
    // A new token takes over once the old one is revoked.
    const old = platform.control.listTokens('acme').find((x) => x.name === 'acme-machine')!
    platform.control.revokeToken(old.id, 'acme')
    expect((await send({}, other.token)).status).toBe(200)
  })
})

describe('reports', () => {
  test('the latest one is shown', async () => {
    await send()
    await send({ checks: [{ check: 'cpu', level: 0, text: 'calm' }] })
    const box = await machine()
    expect(box).toMatchObject({ name: 'box', online: true, level: 0, facts: { cpus: 8 } })
    expect(box.checks).toEqual([{ check: 'cpu', level: 0, text: 'calm' }])
    expect(box.jobs[1]).toMatchObject({ id: 'container:db', level: 2, mem: null, can: [] })
    const { machines } = (await call(t['acme.viewer'], '/machines')).body
    expect(machines).toHaveLength(1)
    expect(machines[0].jobs).toEqual({ total: 2, failing: 1 })
  })

  test('a machine that goes quiet is away, and its level says look', async () => {
    await send({ checks: [] })
    vi.setSystemTime(NOW + 89_000)
    expect(await machine()).toMatchObject({ online: true, level: 0 })
    vi.setSystemTime(NOW + 91_000)
    expect(await machine()).toMatchObject({ online: false, level: 1 })
  })

  test('nonsense is refused, and unknown parts are dropped', async () => {
    for (const bad of [
      { version: 2 },
      { machine: '../etc' },
      { machine: 7 },
      { jobs: 'many' },
      { jobs: Array(2001).fill({}) },
    ]) {
      expect((await send(bad)).status, JSON.stringify(bad).slice(0, 40)).toBe(422)
    }
    await send({
      jobs: [{ id: 'user:x.service', kind: 'service', can: ['restart', 'rm -rf'], evil: 1 }, 7, {}],
      checks: [{ check: 'c', level: 99, text: 5 }],
      facts: { cpus: 'eight', load: 'high' },
    })
    const box = await machine()
    expect(box.jobs).toHaveLength(1)
    expect(box.jobs[0].can).toEqual(['restart'])
    expect(box.jobs[0]).not.toHaveProperty('evil')
    expect(box.checks).toEqual([{ check: 'c', level: 0, text: '' }])
    expect(box.facts).toMatchObject({ cpus: null, load: [] })
  })

  test('credentials are masked wherever they turn up', async () => {
    const key = `ghp_${'a1B2'.repeat(9)}`
    await send({
      errors: [`x ${key}`],
      checks: [{ check: 'c', level: 0, text: key }],
      alerts: [alert(1, { title: key, key, detail: { message: key, samples: [key] } })],
    })
    const all = JSON.stringify([
      await machine(),
      (await call(t['acme.viewer'], '/machines/box/alerts')).body,
    ])
    expect(all).toContain('[redacted')
    expect(all).not.toContain(key)
  })

  test('a tenant that keeps no text gets no log lines', async () => {
    platform.control.updateTenant('acme', { settings: { content: 'metadata' } })
    const verdict = { verdict: 'degraded', confidence: 1, explanation: 'private' }
    await send({
      alerts: [
        alert(1, {
          title: 'private',
          key: 'private',
          detail: { ident: 'app', message: 'private', samples: ['private'], verdict },
        }),
      ],
    })
    const { alerts } = (await call(t['acme.viewer'], '/machines/box/alerts')).body
    expect(alerts[0]).toMatchObject({ title: 'unit-failed: app', severity: 'high' })
    expect(alerts[0].detail.verdict.verdict).toBe('degraded')
    expect(JSON.stringify(alerts)).not.toContain('private')
  })

  test('it is asked to report more often while somebody looks', async () => {
    expect((await send()).body.next).toBeUndefined()
    await machine()
    expect((await send()).body.next).toBe(5)
    vi.setSystemTime(NOW + 61_000)
    expect((await send()).body.next).toBeUndefined()
  })
})

describe('alerts', () => {
  const open = async () =>
    (await call(t['acme.viewer'], '/machines/box/alerts')).body.alerts.map((a: any) => a.id)

  test('the answer says where to go on, and a later verdict is added', async () => {
    const first = await send({ alerts: [alert(4), alert(7)] })
    expect(first.body.alerts_after).toBe(7)
    const verdict = { verdict: 'noise', confidence: 0.9 }
    await send({ alerts: [alert(7, { detail: { ident: 'systemd', verdict } })] })
    const { alerts } = (await call(t['acme.viewer'], '/machines/box/alerts')).body
    expect(alerts.map((a: any) => a.id)).toEqual([7, 4])
    expect(alerts[0].detail.verdict.verdict).toBe('noise')
  })

  test('acknowledged here counts here at once, and the machine hears of it', async () => {
    await send({ alerts: [alert(1), alert(2), alert(3)] })
    const done = await call(t['acme.member'], '/machines/box/alerts/ack', { ids: [1, 2, 99] })
    expect(done.body).toEqual({ acknowledged: 2 })
    expect(await open()).toEqual([3])
    // The machine still has them open in the report it was writing.
    const { body } = await send({ unacked: [1, 2, 3], alerts: [alert(2)] })
    expect(await open()).toEqual([3])
    expect(body.requests).toMatchObject([{ verb: 'ack', args: { ids: [1, 2] }, by: 'acme-member' }])
  })

  test('acknowledged on the machine counts here', async () => {
    await send({ alerts: [alert(1), alert(2), alert(3)], unacked: [1, 2, 3] })
    // The machine's list starts at 2: it says nothing about 1.
    await send({ alerts: [], unacked: [3], unacked_from: 2 })
    expect(await open()).toEqual([3, 1])
  })

  test('a machine whose database was replaced starts over', async () => {
    await send({ alerts: [alert(500)], newest_alert: 500 })
    const { body } = await send({ alerts: [alert(1)], newest_alert: 1 })
    expect(body.alerts_after).toBe(1)
    expect(await open()).toEqual([1])
  })

  test('news that something is over waits for nobody', async () => {
    await send({ alerts: [alert(1, { severity: 'info', title: 'over after 5 min' })] })
    expect(await open()).toEqual([])
    const all = await call(t['acme.viewer'], '/machines/box/alerts?state=all')
    expect(all.body.alerts).toHaveLength(1)
  })

  test('filters, pages and their limits', async () => {
    await send({
      alerts: [1, 2, 3, 4].map((id) => alert(id, id === 2 ? { severity: 'warn' } : {})),
    })
    const get = async (q: string) =>
      (await call(t['acme.viewer'], `/machines/box/alerts?${q}`)).body
    expect((await get('severity=high,critical')).alerts).toHaveLength(3)
    const page = await get('limit=2')
    expect([page.alerts.map((a: any) => a.id), page.more]).toEqual([[4, 3], true])
    expect((await get('limit=2&before=3')).alerts.map((a: any) => a.id)).toEqual([2, 1])
    for (const bad of ['limit=0', 'limit=501', 'severity=loud', 'state=x', 'before=-1']) {
      expect((await get(bad)).error, bad).toBeDefined()
    }
  })

  test('old ones go with the tenant’s events, but never the newest', async () => {
    const old = NOW / 1000 - 100 * 86400
    await send({ alerts: [alert(1, { ts: old }), alert(2, { ts: old })] })
    await sweepTenant(platform, 'acme', 90)
    expect(await open()).toEqual([2])
    expect((await send()).body.alerts_after).toBe(2)
  })
})

describe('requests', () => {
  const restart = (job = 'user:shop.service', verb = 'restart') =>
    call(t['acme.admin'], `/machines/box/jobs/${verb}`, { job })

  test('asked, handed over once, and answered', async () => {
    await send()
    const { request } = (await restart()).body
    expect(request).toMatchObject({ state: 'waiting', verb: 'restart', by: 'acme-admin' })
    // A second click is the same request.
    expect((await restart()).body.request.id).toBe(request.id)

    const handed = (await send()).body.requests
    expect(handed).toEqual([
      { id: request.id, verb: 'restart', target: 'user:shop.service', args: {}, by: 'acme-admin' },
    ])
    expect((await send()).body.requests).toEqual([])
    expect((await machine()).requests[0].state).toBe('sent')

    await send({ results: [{ id: request.id, ok: true, message: 'restart shop.service' }] })
    expect((await machine()).requests[0]).toMatchObject({ state: 'done', message: /shop/ })
    expect((await restart()).body.request.id).not.toBe(request.id)
  })

  test('only what the machine declared', async () => {
    await send()
    expect((await restart('container:db')).body.error.code).toBe('NOT_ALLOWED')
    expect((await restart('user:shop.service', 'stop')).body.error.code).toBe('NOT_ALLOWED')
    expect((await restart('user:other.service')).status).toBe(404)
    expect((await restart('user:shop.service', 'purge')).status).toBe(404)
    await send({ alert_verbs: [] })
    const mute = await call(t['acme.member'], '/machines/box/patterns/abc123/mute', {})
    expect(mute.body.error.code).toBe('NOT_ALLOWED')
    expect((await send()).body.requests).toEqual([])
  })

  test('muting takes days and a reason, within limits', async () => {
    await send()
    await call(t['acme.member'], '/machines/box/patterns/abc123/mute', { days: 9999, reason: 'x' })
    const { requests } = (await send()).body
    expect(requests[0]).toMatchObject({
      verb: 'mute',
      target: 'abc123',
      args: { days: 30, reason: 'x' },
    })
  })

  test('a machine that is away is not asked', async () => {
    await send()
    vi.setSystemTime(NOW + 200_000)
    expect((await restart()).body.error.code).toBe('AWAY')
  })

  test('an old request is not carried out late', async () => {
    await send()
    await restart()
    vi.setSystemTime(NOW + REQUEST_TTL_MS)
    expect((await send()).body.requests).toEqual([])
    expect((await machine()).requests[0].state).toBe('expired')
  })

  test('no answer is shown as such, and a late one is still taken', async () => {
    await send()
    const { id } = (await restart()).body.request
    await send()
    vi.setSystemTime(NOW + ANSWER_TTL_MS)
    await send()
    expect((await machine()).requests[0].state).toBe('unanswered')
    await send({ results: [{ id, ok: false, message: 'exit 1' }] })
    expect((await machine()).requests[0]).toMatchObject({ state: 'failed', message: 'exit 1' })
  })

  test('another machine cannot answer for it', async () => {
    await send()
    const { id } = (await restart()).body.request
    await send()
    const other = token('acme', 'machine', 'other').token
    await send({ machine: 'box2', results: [{ id, ok: true, message: 'x' }] }, other)
    expect((await machine()).requests[0].state).toBe('sent')
  })

  test('every request is in the audit log', async () => {
    await send()
    await restart()
    const log = (await call(t['acme.admin'], '/tenant/audit')).body
    expect(JSON.stringify(log)).toContain('POST /machines/box/jobs/restart')
  })
})

test('a control database from before the machine role keeps its tokens and sessions', () => {
  const path = join(dir, 'old.db')
  const now = new ControlDb(path)
  now.createTenant({ id: 'acme' })
  const { token: secret, info } = now.createToken({ tenantId: 'acme', role: 'admin', name: 'a' })
  const session = now.createWebSession(info.id, 1e9)
  now.close()
  // Put the table back as it was.
  const db = new Database(path)
  db.pragma('foreign_keys = OFF')
  const { sql } = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tokens'")
    .get() as { sql: string }
  db.exec(`CREATE TABLE keep AS SELECT * FROM tokens; DROP TABLE tokens;
    ${sql.replace(",'machine'", '')};
    INSERT INTO tokens SELECT * FROM keep; DROP TABLE keep;`)
  db.pragma('user_version = 1')
  db.close()

  const again = new ControlDb(path)
  expect(again.authenticateToken(secret)?.name).toBe('a')
  expect(again.authenticateWebSession(session)?.name).toBe('a')
  expect(() => again.createToken({ tenantId: 'acme', role: 'machine', name: 'box' })).not.toThrow()
  expect(() => again.createToken({ tenantId: 'nobody', role: 'machine', name: 'x' })).toThrow()
  again.close()
})
