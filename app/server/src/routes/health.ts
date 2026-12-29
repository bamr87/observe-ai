// app/server/src/routes/health.ts
//
// Open to anyone who can reach the server: the hook CLI asks it whether the
// right server is running, and the dashboard asks before anyone signs in. So it
// says which program this is, and nothing about whose data it holds.

import { Hono } from 'hono'
import { config } from '../config'
import { getConsumerCount } from '../consumer-tracker'
import { getClientCount } from '../websocket'
import type { Platform } from '../platform/platform'

export default function healthRouter(platform: Pick<Platform, 'ready'>) {
  const router = new Hono()
  router.get('/health', (c) => {
    const ok = platform.ready()
    return c.json(
      {
        ok,
        id: config.apiId,
        version: config.version,
        logLevel: config.logLevel,
        runtime: config.runtime,
        activeConsumers: getConsumerCount(),
        activeClients: getClientCount(),
        transcriptStatsEnabled: config.transcriptStats.enabled,
      },
      ok ? 200 : 503,
    )
  })
  return router
}
