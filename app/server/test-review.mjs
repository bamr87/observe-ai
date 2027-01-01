// Only in an isolated review image with empty /data and /dev/shm.
import { existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { Platform } from './src/platform/platform.ts'
import { createApp } from './src/app.ts'

assert(!existsSync('/data/control.db') && !existsSync('/dev/shm/observe-review.sock'))
const platform = new Platform({ dataDir: '/data' })
platform.control.createTenant({ id: 'default' })
platform.stores.acquire('default').release()
const create = (role, name) =>
  platform.control.createToken({ tenantId: 'default', role, name }).token
const token = create('viewer', 'codex-local-viewer')
const ingest = create('ingest', 'collector')
const app = createApp(platform)
const host = '127.0.0.1:4990',
  origin = 'http://' + host
const headers = {
  host,
  origin,
  'sec-fetch-site': 'same-origin',
  'x-observe-review': 'local',
  'content-type': 'application/json',
}
const post = (path, data, extra) =>
  app.request(origin + '/api/' + path, {
    method: 'POST',
    headers: { ...headers, ...extra },
    body: JSON.stringify(data),
  })
const login = async (token) =>
  (await post('auth/login', { token })).headers.get('set-cookie').split(';')[0]
const cookie = await login(token)
const read = (extra = {}) =>
  app
    .request(origin + '/api/review?session=s', { headers: { ...headers, cookie, ...extra } })
    .then((r) => r.json())
const worker = spawn(process.execPath, [
  '--input-type=module',
  '-e',
  readFileSync('../collectors/xe/review.mjs', 'utf8'),
])
try {
  worker.stdin.write('{}\n')
  await once(worker.stdout, 'data')
  const sentinel = 'privateFixture42'
  const data = {
    agentId: 'a',
    agentClass: 'codex',
    sessionId: 's',
    hookName: 'PreToolUse',
    timestamp: Date.now(),
    payload: { input: { password: sentinel } },
  }
  assert.equal((await post('events', data, { authorization: 'Bearer ' + ingest })).status, 201)
  let result
  for (let i = 0; i < 30; i++) {
    result = await read()
    if (result.matched) break
    await delay(20)
  }
  assert.equal(result.matched, 1)
  assert.equal(result.matches[1].values.input.password, sentinel)
  assert.deepEqual(await read({ authorization: 'Bearer ' + token }), { active: false })
  assert.deepEqual(await read({ cookie: await login(create('viewer', 'other')) }), {
    active: false,
  })
  assert.deepEqual(await read({ 'sec-fetch-site': 'cross-site' }), { active: false })
  const res = await app.request(origin + '/api/sessions/s/events', { headers: { host, cookie } })
  assert.equal(res.status, 200)
  assert(!(await res.text()).includes(sentinel))
  const done = once(worker, 'exit')
  assert.equal((await post('review/end', {}, { cookie })).status, 200)
  await done
  assert.deepEqual(await read(), {})
  console.log('PASS live flag, local cookie isolation, masked archive, review teardown')
} finally {
  worker.kill()
  platform.close()
}
