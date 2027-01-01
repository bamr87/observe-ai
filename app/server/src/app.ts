import { desktopAuth } from './desktop-auth'
// app/server/src/app.ts
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { serveStatic } from '@hono/node-server/serve-static'
import path from 'path'
import fs from 'fs'
import { config } from './config'
import { resolveCorsOrigin } from './cors'
import { apiError } from './errors'
import { gate, perimeter, type AppEnv } from './platform/gate'
import { adminRouter, loginRouter } from './platform/routes'
import type { Platform } from './platform/platform'

import eventsRouter from './routes/events'
import filtersRouter from './routes/filters'
import projectsRouter from './routes/projects'
import sessionsRouter, { NEXT_CURSOR_HEADER } from './routes/sessions'
import agentsRouter from './routes/agents'
import adminDataRouter from './routes/admin'
import healthRouter from './routes/health'
import consumerRouter from './routes/consumer'
import callbacksRouter from './routes/callbacks'
import notificationsRouter from './routes/notifications'
import changelogRouter from './routes/changelog'
import transcriptStatsRouter from './routes/transcript-stats'
import modelsRouter from './routes/models'
import machinesRouter from './machines/routes'
import telemetryRouter from './telemetry/routes'
import reviewRouter from './routes/review'
import insightsRouter from './routes/insights'

export function createApp(platform: Platform) {
  const app = new Hono<AppEnv>()

  app.use('*', async (c, next) => {
    const done = platform.metrics.requests.startTimer()
    await next()
    done({ method: c.req.method, permission: c.get('permission') ?? 'none', status: c.res.status })
  })
  app.use('*', perimeter())
  app.use(
    '*',
    cors({
      origin: resolveCorsOrigin(config.corsAllowedOrigins ?? []),
      exposeHeaders: [NEXT_CURSOR_HEADER],
    }),
  )

  // Open to anyone: liveness, readiness, and the way in.
  app.get('/healthz', (c) => c.json({ ok: true }))
  app.get('/readyz', (c) => {
    const ok = platform.ready()
    return c.json({ ok }, ok ? 200 : 503)
  })
  app.route('/api', healthRouter(platform))
  app.route('/', loginRouter(platform))
  app.route('/', desktopAuth(platform))

  // Everything below needs a credential. The gate reads the body, after it has
  // decided whom to let in.
  app.use('/api/*', gate(platform))
  app.use('/metrics', gate(platform))

  app.get('/metrics', async (c) => {
    const { metrics, stores, control } = platform
    metrics.openStores.set(stores.openCount())
    metrics.dbBytes.reset()
    for (const t of control.listTenants()) {
      metrics.dbBytes.set({ tenant: t.id }, stores.sizeBytes(t.id))
    }
    return c.text(await metrics.registry.metrics(), 200, {
      'Content-Type': metrics.registry.contentType,
    })
  })
  app.route('/api', adminRouter(platform))
  app.route('/api', reviewRouter)
  app.route('/api', eventsRouter)
  app.route('/api', projectsRouter)
  app.route('/api', sessionsRouter)
  app.route('/api', agentsRouter)
  app.route('/api', adminDataRouter)
  app.route('/api', consumerRouter)
  app.route('/api', callbacksRouter)
  app.route('/api', notificationsRouter)
  app.route('/api', changelogRouter)
  app.route('/api', filtersRouter)
  app.route('/api', transcriptStatsRouter)
  app.route('/api', modelsRouter)
  app.route('/api', machinesRouter)
  app.route('/api', telemetryRouter)
  app.route('/api', insightsRouter)

  // Global error handler — catches any uncaught exception from a route
  // handler. The detail stays in the server's log: it can hold a file path or
  // a query, and the caller may be another company's user.
  app.onError((err, c) => {
    console.error(`[server] ${c.req.method} ${c.req.path} failed:`, err)
    return c.json({ error: { message: 'Internal server error', path: c.req.path } }, 500)
  })

  // Return 404 for unmatched API routes before the SPA fallback
  app.all('/api/*', (c) => apiError(c, 404, 'Not found'))

  // Serve built client static files when clientDistPath is configured
  const clientDistPath = config.clientDistPath
  if (clientDistPath && fs.existsSync(clientDistPath)) {
    app.use('/*', serveStatic({ root: path.relative(process.cwd(), clientDistPath) }))

    // SPA fallback: serve index.html for all non-API routes
    const indexHtml = fs.readFileSync(path.join(clientDistPath, 'index.html'), 'utf8')
    app.get('*', (c) => c.html(indexHtml))
  } else if (config.isDev) {
    // Dev mode: redirect unmatched GET requests to the Vite dev client
    const devClientUrl = `http://localhost:${config.devClientPort}`
    app.get('*', (c) => c.redirect(devClientUrl, 302))
  }

  return app
}
