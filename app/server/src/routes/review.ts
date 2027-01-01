import { existsSync } from 'node:fs'
import { createConnection } from 'node:net'
import { Hono, type Context } from 'hono'
import type { AppEnv } from '../platform/gate'

// Only an explicitly started local worker has the original values. The usual
// event, export, stream, metrics and ingest routes never return this data.
export function localViewer(c: Context<AppEnv>) {
  const user = c.get('principal')
  const host = c.req.header('host')
  return (
    c.get('dbPath') === '/data/tenants/default/observe.db' &&
    c.get('tenant')?.settings.content === 'redacted' &&
    user.tenantId === 'default' &&
    c.get('viaCookie') &&
    user.name === 'codex-local-viewer' &&
    user.role === 'viewer' &&
    (host === '127.0.0.1:4990' || host === 'localhost:4990') &&
    c.req.header('sec-fetch-site') === 'same-origin' &&
    c.req.header('x-observe-review') === 'local'
  )
}

const path = '/dev/shm/observe-review.sock'
export function reviewIncoming(id: number, payload: Record<string, unknown>) {
  if (existsSync(path)) void query({ id, incoming: payload })
}

function query(request: object) {
  if (!existsSync(path)) return Promise.resolve(null)
  return new Promise<string | null>((resolve) => {
    const socket = createConnection(path)
    socket.setTimeout(15000, () => socket.destroy())
    socket.setEncoding('utf8')
    let response = ''
    socket.once('connect', () => socket.write(JSON.stringify(request) + '\n'))
    socket.on('data', (chunk) => {
      response += chunk
    })
    socket.on('end', () => resolve(response || null))
    socket.on('error', () => socket.destroy())
    socket.on('close', () => resolve(null))
  })
}
const router = new Hono<AppEnv>()
router.get('/review', async (c) => {
  if (!localViewer(c)) return c.json({ active: false })
  const session = c.req.query('session')
  const id = Number(c.req.query('id'))
  const body = await query({
    session,
    id: id > 0 ? id : undefined,
    list: c.req.query('list') === '1',
    finding: id > 0 && !session ? c.req.query('finding')?.slice(0, 36) : undefined,
  })
  return c.body(body ?? '{}', 200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  })
})
// Only the same local viewer that can inspect originals can annotate findings.
// No free text or raw values are accepted, including on export notices.
router.post('/review/decision', async (c) => {
  if (!localViewer(c)) return c.json({ ok: false }, 403)
  const body = await c.req.json<Record<string, unknown>>().catch(() => null)
  const { id, status, lastId } = body ?? {}
  if (
    typeof id !== 'string' ||
    !/^[-a-f0-9]{36}$/.test(id) ||
    !Number.isSafeInteger(lastId) ||
    typeof status !== 'string' ||
    !['open', 'reviewed', 'confirmed', 'dismissed', 'remediated'].includes(status)
  )
    return c.json({ ok: false }, 400)
  const result = await query({ decision: { id, status, lastId } })
  if (!result || !JSON.parse(result).ok) return c.json({ ok: false }, 409)
  return c.json({ ok: true })
})
router.post('/review/download', async (c) => {
  if (!localViewer(c)) return c.json({ ok: false }, 403)
  const body = await c.req.json<Record<string, unknown>>().catch(() => null)
  const ids = body?.ids
  if (
    !Array.isArray(ids) ||
    ids.length > 2000 ||
    !ids.every((id) => Number.isSafeInteger(id) && id > 0)
  )
    return c.json({ ok: false }, 400)
  const result = await query({ download: ids })
  return c.json({ ok: !!result })
})
router.post('/review/end', async (c) => {
  if (!localViewer(c)) return c.json({ active: false }, 403)
  await query({ end: true })
  return c.json({ active: false })
})
export default router
