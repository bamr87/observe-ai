// Local review deployment only. A same-origin browser can ask the Deck user
// to authorize a sign-in. Only the desktop helper can answer the request.
import { createConnection } from 'node:net'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { Platform } from './platform/platform'
import type { AppEnv } from './platform/gate'

const socketPath = '/data/desktop-approval.sock'

function requestApproval(number: string, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection(socketPath)
    const finish = (ok: boolean) => {
      signal.removeEventListener('abort', abort)
      socket.destroy()
      resolve(ok)
    }
    const abort = () => finish(false)
    signal.addEventListener('abort', abort, { once: true })
    socket.setTimeout(75000, abort)
    socket.once('error', abort)
    socket.once('close', abort)
    socket.once('connect', () => socket.write(number + '\n'))
    let answer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      answer += chunk
      if (answer.length > 32) return finish(false)
      if (answer.includes('\n')) finish(answer === 'allow ' + number + '\n')
    })
  })
}

export function desktopAuth(platform: Platform) {
  const router = new Hono<AppEnv>()
  let pending = false
  let retryAfter = 0
  router.post('/api/auth/desktop', bodyLimit({ maxSize: 128 }), async (c) => {
    const host = c.req.header('host')
    if (
      !['127.0.0.1:4990', 'localhost:4990'].includes(host || '') ||
      c.req.header('origin') !== 'http://' + host ||
      c.req.header('sec-fetch-site') !== 'same-origin' ||
      c.req.header('x-observe-approval') !== 'viewer'
    ) {
      return c.json({ error: 'Open the local dashboard directly to sign in.' }, 403)
    }
    const body = await c.req.json<{ number?: unknown }>().catch(() => null)
    if (pending || Date.now() < retryAfter) {
      return c.json({ error: 'Another request is pending. Try again shortly.' }, 429)
    }
    const number = body?.number
    if (typeof number !== 'string' || !/^[0-9]{6}$/.test(number)) {
      return c.json({ error: 'Invalid request number.' }, 400)
    }
    pending = true
    retryAfter = Date.now() + 12000
    try {
      const ok = await requestApproval(number, c.req.raw.signal)
      if (!ok)
        return c.json(
          { error: 'The Deck did not approve this sign-in. Try again from the desktop.' },
          403,
        )
      const user = platform.control
        .listTokens('default')
        .find(
          (t) =>
            t.role === 'viewer' &&
            t.name === 'codex-local-viewer' &&
            !t.revokedAt &&
            (!t.expiresAt || t.expiresAt > Date.now()),
        )
      if (!user) return c.json({ error: 'The local viewer is unavailable.' }, 503)
      c.header('Cache-Control', 'no-store')
      return c.json({ code: platform.issueLoginCode(user.id) })
    } finally {
      pending = false
    }
  })
  return router
}
