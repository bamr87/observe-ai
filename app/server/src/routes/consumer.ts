// app/server/src/routes/consumer.ts

import { Hono, type Context } from 'hono'
import type { Principal } from '../platform/control-db'
import { heartbeat, deregister } from '../consumer-tracker'
import { apiError } from '../errors'
import { isId } from '../limits'

type Env = { Variables: { principal: Principal } }

const router = new Hono<Env>()

/** Two tokens may pick the same consumer id; neither can touch the other's. */
const own = (c: Context<Env>, id: string) => `${c.get('principal').tokenId}:${id}`

async function idFrom(c: Context<Env>): Promise<string | null> {
  const body = (await c.req.json().catch(() => null)) as { id?: unknown } | null
  return isId(body?.id) ? body.id : null
}

/** Register or refresh a consumer. Body: { id: string } */
router.post('/consumer/heartbeat', async (c) => {
  const id = await idFrom(c)
  if (!id) return apiError(c, 400, 'id is required')
  const activeConsumers = heartbeat(own(c, id))
  return c.json({ ok: true, activeConsumers })
})

/** Deregister a consumer. Body: { id: string } */
router.post('/consumer/deregister', async (c) => {
  const id = await idFrom(c)
  if (!id) return apiError(c, 400, 'id is required')
  const counts = deregister(own(c, id))
  return c.json({ ok: true, ...counts })
})

export default router
