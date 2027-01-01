// Run in a disposable Node container, isolated from live sessions and approvals.
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { createApp } from './src/app.ts'
import { Platform } from './src/platform/platform.ts'

const platform = new Platform({ dataDir: '/tmp/test' })
platform.control.createTenant({ id: 'default' })
platform.control.createToken({ tenantId: 'default', role: 'viewer', name: 'codex-local-viewer' })
const host = '127.0.0.1:4990',
  origin = 'http://' + host
const headers = {
  host,
  origin,
  'sec-fetch-site': 'same-origin',
  'x-observe-approval': 'viewer',
  'content-type': 'application/json',
}
let app = createApp(platform)
const post = (route, json, extra = {}) =>
  app.request(origin + '/api/auth/' + route, {
    method: 'POST',
    headers: { ...headers, ...extra },
    body: JSON.stringify(json),
  })
const number = '123456'
const ask = (extra = {}) => post('desktop', { number }, extra)
const server = createServer((socket) =>
  socket.once('data', (data) => {
    assert.equal(String(data), number + '\n')
    socket.end(decision + ' ' + number + '\n')
  }),
)
let decision = 'deny'
try {
  assert.equal((await ask({ origin: 'http://elsewhere.example' })).status, 403)
  assert.equal((await ask({ 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await post('desktop', { number: 'abc' })).status, 400)
  assert.equal((await ask()).status, 403)
  server.listen('/data/desktop-approval.sock')
  await once(server, 'listening')
  app = createApp(platform)
  assert.equal((await ask()).status, 403)
  assert.equal((await ask()).status, 429)
  decision = 'allow'
  app = createApp(platform)
  const result = await ask()
  assert.equal(result.status, 200)
  const { code } = await result.json()
  assert.ok(code)
  const login = await post('login', { code })
  assert.equal(login.status, 200)
  assert.deepEqual((await login.json()).permissions, ['read'])
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const me = await app.request(origin + '/api/auth/me', { headers: { host, cookie } })
  assert.equal((await me.json()).role, 'viewer')
  assert.equal((await post('login', { code })).status, 401)
  console.log('PASS: origin, input, offline, denial, cooldown, approval, read-only cookie, replay')
} finally {
  server.close()
  platform.close()
}
