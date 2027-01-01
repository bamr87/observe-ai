// The routes as the server serves them: who may ask, what is refused, and that one
// tenant's questions wait for each other and not for anyone else's.

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../app'
import { Platform } from '../platform/platform'
import { answer, Busy } from '../insights/runner'
import type { EventStore } from '../storage/types'

let dir: string
let platform: Platform
let app: ReturnType<typeof createApp>
const tokens: Record<string, string> = {}

const get = (as: string, path: string) =>
  app.request(`/api/insights/${path}`, { headers: { Authorization: `Bearer ${tokens[as]}` } })
const body = async (as: string, path: string): Promise<any> => (await get(as, path)).json()

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  dir = mkdtempSync(join(tmpdir(), 'observe-ai-insights-'))
  platform = new Platform({ dataDir: dir })
  app = createApp(platform)
  for (const tenantId of ['acme', 'globex']) {
    platform.control.createTenant({ id: tenantId })
    for (const role of ['admin', 'viewer', 'ingest'] as const) {
      const { token } = platform.control.createToken({ tenantId, role, name: role })
      tokens[`${tenantId}.${role}`] = token
    }
    const sent = await app.request('/api/events', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens[`${tenantId}.ingest`]}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        agentClass: 'claude-code',
        sessionId: 'same-session',
        agentId: 'same-session',
        hookName: 'UserPromptSubmit',
        timestamp: Date.now(),
        payload: { prompt: `private to ${tenantId}` },
        _meta: { project: { slug: 'app' }, session: { startCwd: '/srv/app' } },
      }),
    })
    expect(sent.status).toBe(201)
  }
})
afterEach(() => {
  platform.close()
  rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const ROUTES = [
  'activity',
  'status',
  'sessions',
  'session?session=same-session&include=prompts',
  'events?session=same-session',
  'waiting',
  'flow',
  'summary?group_by=repo',
]

test('a viewer reads its own tenant and an ingest token nothing', async () => {
  for (const path of ROUTES) {
    const doc = await body('acme.viewer', path)
    expect(doc.available, path).toBe(true)
    expect(JSON.stringify(doc)).not.toContain('globex')
    expect((await get('acme.ingest', path)).status).toBe(403)
  }
  const { sessions } = await body('globex.viewer', 'sessions')
  expect(sessions[0]).toMatchObject({ title: 'private to globex', url: '#/app/same-session' })
})

test('a bad question is 422 and says what is wrong', async () => {
  for (const [path, message] of [
    ['activity?window_s=1799', 'window_s must be'],
    ['activity?window_s=7776001', 'window_s must be'],
    ['sessions?window=31d', 'at most 30 days'],
    ['sessions?window=soon', 'window must look like'],
    ['sessions?limit=0', 'limit must be a whole number from 1 to 100'],
    ['sessions?timeline=maybe', 'timeline must be true or false'],
    ['session', 'session must be'],
    ['session?session=x&include=all', 'include must be one of'],
    ['events?session=same-session&since=soon', 'since must be'],
    ['events?session=same-session&limit=201', 'limit must be'],
    ['summary?group_by=mood', 'group_by must be one of'],
    ['flow?window=123456789d', 'limited to 8 characters'],
  ]) {
    const res = await get('acme.viewer', path)
    const { error } = (await res.json()) as any
    expect([res.status, error.code], path).toEqual([422, 'BAD_QUERY'])
    expect(error.message).toContain(message)
  }
  expect((await body('acme.viewer', 'session?session=nope')).error.code).toBe('NO_SESSION')
})

test("a tenant's own settings name its hosts and repositories", async () => {
  const change = (settings: unknown) =>
    app.request('/api/tenant/settings', {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${tokens['acme.admin']}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(settings),
    })
  expect((await body('acme.viewer', 'sessions')).sessions[0]).toMatchObject({
    host: 'local',
    repo: 'app',
  })
  const res = await change({ hosts: { build: '/srv/' }, repositories: { main: ['app'] } })
  expect(res.status).toBe(200)
  expect((await body('acme.viewer', 'sessions')).sessions[0]).toMatchObject({
    host: 'build',
    repo: 'main',
  })
  expect((await body('globex.viewer', 'sessions')).sessions[0].host).toBe('local')
  for (const bad of [
    { hosts: ['/srv/'] },
    { hosts: { build: 5 } },
    { hosts: { 'a b': '/' } },
    { repositories: { main: 'app' } },
    { repositories: { main: ['a/b'] } },
  ]) {
    expect((await change(bad)).status, JSON.stringify(bad)).toBe(400)
  }
})

test('the same question is worked out once, and others wait in line', async () => {
  const store = {} as EventStore
  const other = {} as EventStore
  let running = 0
  let most = 0
  const work = vi.fn(async () => {
    most = Math.max(most, ++running)
    await new Promise((done) => setTimeout(done, 2))
    running--
    return 'done'
  })
  const same = answer(store, 'q', work)
  expect(answer(store, 'q', work)).toBe(same)
  await Promise.all([same, answer(store, 'q2', work), answer(store, 'q3', work)])
  expect([work.mock.calls.length, most]).toEqual([3, 1])
  await answer(store, 'q', work)
  expect(work).toHaveBeenCalledTimes(3) // still fresh

  const line = Array.from({ length: 20 }, (_, i) => answer(store, `w${i}`, work))
  await expect(answer(store, 'one too many', work)).rejects.toThrow(Busy)
  await expect(answer(other, 'someone else', work)).resolves.toBe('done')
  await Promise.all(line)
})

test('a failed answer is not kept', async () => {
  const store = {} as EventStore
  await expect(answer(store, 'q', () => Promise.reject(new Error('no')))).rejects.toThrow('no')
  await expect(answer(store, 'q', async () => 'yes')).resolves.toBe('yes')
})

test('activity exposes sparse counts for this tenant only, without prompt content', async () => {
  const result = await body('acme.viewer', 'activity?window_s=1800')
  expect(result).toMatchObject({ step: 75000, bins: 24, limit: 1000 })
  expect(result.rows).toEqual([
    { sessionId: 'same-session', bucket: 23, events: 1, prompts: 1, tools: 0, failures: 0 },
  ])
  expect(JSON.stringify(result)).not.toContain('private')
})
