// Gives the dashboard a key to Phoenix that can read and nothing else: a viewer
// account, and an API key of that account. Kept once made, while it still works.
import { randomBytes } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'

const { PHOENIX_URL, PHOENIX_ADMIN_SECRET, KEY_FILE } = process.env
const email = 'reader@observe-ai.internal'

async function phoenix(path, { token, method, body, wanted = [200, 201, 204] } = {}) {
  const res = await fetch(PHOENIX_URL + path, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  if (!wanted.includes(res.status)) throw new Error(`${method ?? ''} ${path}: ${res.status}`)
  return res
}

for (let tries = 60; ; tries--) {
  try {
    await phoenix('/v1/projects', { wanted: [200, 401] })
    break
  } catch (err) {
    if (tries === 0) throw err
    await new Promise((r) => setTimeout(r, 2000))
  }
}

let key = ''
try {
  key = readFileSync(KEY_FILE, 'utf8').trim()
} catch {
  // the first start
}
const works = key && (await phoenix('/v1/user', { token: key, wanted: [200, 401] })).status === 200
if (!works) {
  const admin = { token: PHOENIX_ADMIN_SECRET }
  const { data: users } = await (await phoenix('/v1/users?limit=1000', admin)).json()
  const old = users.find((u) => u.email === email)
  if (old) await phoenix(`/v1/users/${old.id}`, { ...admin, method: 'DELETE' })

  // Only an account that signs in can make a key. The password is not kept, so
  // nobody signs in with it again.
  const password = `Aa1-${randomBytes(32).toString('hex')}`
  const user = { auth_method: 'LOCAL', email, username: 'observe-ai', role: 'VIEWER', password }
  await phoenix('/v1/users', { ...admin, body: { user, send_welcome_email: false } })
  const signedIn = await phoenix('/auth/login', { body: { email, password } })
  const session = /phoenix-access-token=([^;]+)/.exec(signedIn.headers.getSetCookie().join('\n'))[1]
  const made = await phoenix('/v1/user/api_keys', {
    token: session,
    body: { data: { name: 'observe-ai dashboard' } },
  })
  writeFileSync(`${KEY_FILE}.new`, (await made.json()).data.key, { mode: 0o600 })
  renameSync(`${KEY_FILE}.new`, KEY_FILE)
}
console.log('traces: the dashboard has a key that can only read')
