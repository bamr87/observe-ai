// app/server/src/index.ts
import type { Server } from 'http'
import { serve } from '@hono/node-server'
import { createApp } from './app'
import { attachWebSocket } from './websocket'
import { config } from './config'
import { startConsumerSweep } from './consumer-tracker'
import { Platform } from './platform/platform'
import { startRetention } from './platform/retention'

// Databases, their write-ahead logs and the tokens are for this user only.
process.umask(0o077)

const platform = new Platform({ dataDir: config.dataDir, maxOpenStores: config.maxOpenStores })
platform.bootstrap()

const app = createApp(platform)
const stopRetention = startRetention(platform)
let stopping = false

function start(retries = 3) {
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.bindHost }, () => {
    console.log(`Observe AI ${config.version} on http://${config.bindHost}:${config.port}`)
  }) as unknown as Server

  // Someone who sends slowly, or never reads the answer, holds memory and a place.
  server.headersTimeout = 20_000
  server.requestTimeout = 60_000
  server.timeout = 300_000
  server.maxConnections = config.maxConnections

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE' && retries > 0) {
      console.log(`Port ${config.port} in use, retrying in 1s... (${retries} left)`)
      setTimeout(() => start(retries - 1), 1000)
    } else {
      console.error(err)
      process.exit(1)
    }
  })

  const stopStream = attachWebSocket(server, platform)
  startConsumerSweep()

  const stop = (signal: string) => {
    if (stopping) return
    stopping = true
    console.log(`${signal}: finishing open requests`)
    stopRetention()
    stopStream()
    const finish = () => {
      platform.close()
      process.exit(0)
    }
    server.close(finish)
    setTimeout(finish, 8000).unref()
  }
  process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))
}

start()
