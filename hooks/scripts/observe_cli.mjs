#!/usr/bin/env node
// hooks/scripts/observe_cli.mjs
// CLI entrypoint for Observe AI plugin.
// Thin dispatcher — command implementations live in lib/.

import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { getConfig } from './lib/config.mjs'
import { getJson, postJson } from './lib/http.mjs'
import { operatorToken } from './lib/credentials.mjs'
import { createLogger } from './lib/logger.mjs'
import { adminRunArgs, startServer, stopServer } from './lib/docker.mjs'
import { removeDatabase } from './lib/fs.mjs'
import { hookCommand, hookSyncCommand, hookAutostartCommand } from './lib/hooks.mjs'

const cliArgs = parseArgs(process.argv.slice(2))
const config = getConfig(cliArgs)
const log = createLogger('cli.log', config)

switch (cliArgs.commands[0] || 'help') {
  case 'help':
    console.log('Usage: node observe_cli.mjs <command> [--base-url URL] [--project-slug SLUG]')
    console.log('  hook:            Send an event (fire-and-forget)')
    console.log('  hook-sync:       Send an event and return systemMessage JSON')
    console.log('  hook-autostart:  Like hook-sync, but auto-starts server if unreachable')
    console.log('  health:          Check the server health')
    console.log(
      '  open [view]:     Print a link that signs a browser in (works once, for 2 minutes)',
    )
    console.log('  admin:           Manage tenants and tokens, import, back up (admin --help)')
    console.log('  start:           Start the server')
    console.log('  stop:            Stop the server')
    console.log('  restart:         Restart the server')
    console.log('  db-reset:        Delete the SQLite database [--force to skip confirmation]')
    console.log('  logs-server:     Show Docker container logs (passthrough, e.g. -f, -n 100)')
    console.log('  logs-cli [-n N]: Tail the local cli.log file (default 20 lines)')
    console.log('  logs-mcp [-n N]: Tail the local mcp.log file (default 20 lines)')
    process.exit(0)
  case 'hook':
    hookCommand(config, log)
    break
  case 'hook-sync':
    hookSyncCommand(config, log)
    break
  case 'hook-autostart':
    hookAutostartCommand(config, log)
    break
  case 'health':
    healthCommand()
    break
  case 'open':
    openCommand()
    break
  case 'admin':
    adminCommand()
    break
  case 'start':
    startCommand()
    break
  case 'stop':
    stopCommand()
    break
  case 'restart':
    startCommand('Restarting server...')
    break
  case 'db-reset':
    dbResetCommand()
    break
  case 'logs-server':
    logsServerCommand()
    break
  case 'logs-cli':
    logsFileCommand('cli.log')
    break
  case 'logs-mcp':
    logsFileCommand('mcp.log')
    break
  default:
    console.error(`Unknown command: ${cliArgs.commands[0]}`)
    console.error('Run `node observe_cli.mjs help` to see available commands.')
    process.exit(1)
}

// -- Commands -----------------------------------------------------

/**
 * Get health and runtime info about the server.
 * Used by /observe and /observe status skills.
 */
async function healthCommand(exit = true) {
  log.trace('CLI health command invoked')
  const healthUrl = `${config.apiBaseUrl}/health`
  const result = await getJson(healthUrl, { log })
  if (result.status === 200 && result.body?.ok) {
    const b = result.body
    const isDocker = b.runtime === 'docker'
    const runtime = isDocker ? `Docker` : 'local server'

    console.log(`Raw ${healthUrl} response:`)
    console.log(JSON.stringify(b, null, 2))
    console.log('')
    console.log('Hooks CLI (local):')
    console.log(`  CLI Path: ${config.cliPath}`)
    console.log(`  Log Level: ${config.logLevel || 'unknown'}`)
    console.log(`  Logs: ${config.logsDir}`)
    console.log(
      `  Allowed Callbacks: ${
        config.allowedCallbacks.size ? [...config.allowedCallbacks].join(', ') : 'none'
      }`,
    )
    console.log('')
    console.log(`Observe AI Server (${runtime}):`)
    console.log(`  Version: v${b.version || 'unknown'}`)
    console.log(`  Dashboard: ${config.baseOrigin}`)
    console.log(`  API: ${config.apiBaseUrl}`)
    console.log(`  Runtime: ${runtime}`)
    if (isDocker) {
      console.log(`  Container Name: ${config.containerName}`)
      console.log(`  Image: ${config.dockerImage}`)
    }
    if (!config.hasCustomApiUrl) console.log(`  Data: ${config.dataDir}`)
    console.log(`  Log Level: ${b.logLevel || 'unknown'}`)

    if (config.expectedVersion && b.version && config.expectedVersion !== b.version) {
      console.log('')
      console.log(`⚠ Version mismatch: CLI is v${config.expectedVersion}, server is v${b.version}`)
      console.log(`  To update the server, run: node ${config.cliPath} restart`)
    }
    exit && process.exit(0)
  } else if (result.status === 0) {
    console.log(`Observe AI server is not running.`)
    console.log(`  Checked: ${healthUrl}`)
    console.log(`  Error: ${result.error || 'connection refused'}`)
    exit && process.exit(1)
  } else {
    console.log(`Observe AI server error (HTTP ${result.status}):`)
    console.log(JSON.stringify(result.body, null, 2))
    exit && process.exit(1)
  }
}

/**
 * Print a sign-in link. The code in it works once and for two minutes, and it
 * sits after the `#`, which browsers do not send to servers or proxies.
 */
async function openCommand() {
  const token = operatorToken(config)
  if (!token) {
    console.error(
      'No local operator token. For a shared server, sign in with the token you were given.',
    )
    process.exit(1)
  }
  const result = await postJson(`${config.apiBaseUrl}/auth/code`, {}, { log, token })
  if (result.status !== 200) {
    console.error(
      result.status === 0
        ? 'Observe AI server is not running. Start it with: observe_cli.mjs start'
        : `The server refused the local operator token (HTTP ${result.status}).`,
    )
    process.exit(1)
  }
  const view = cliArgs.commands[1] ?? ''
  const origin = config.baseOrigin.replace('127.0.0.1', 'localhost')
  console.log(`${origin}/#code=${result.body.code}${view && `&view=${encodeURIComponent(view)}`}`)
}

/** Hand the rest of the command line to the server's own admin CLI. */
async function adminCommand() {
  const argv = cliArgs.commands.slice(1)
  let command = resolve(config.installDir, 'app/server/node_modules/.bin/tsx')
  let args = [resolve(config.installDir, 'app/server/src/cli.ts'), ...argv]
  if (config.runtime === 'docker') {
    const mounts = []
    if (argv[0] === 'import' && argv[1]) {
      const file = resolve(argv[1])
      mounts.push(`${dirname(file)}:/import`)
      argv[1] = `/import/${basename(file)}`
    }
    command = 'docker'
    args = await adminRunArgs(config, argv, mounts)
  }
  const child = spawn(command, args, {
    stdio: 'inherit',
    env: { ...process.env, OBSERVE_AI_DATA_DIR: config.dataDir },
  })
  child.on('error', (err) => {
    console.error(`Failed to run ${command}: ${err.message}`)
    process.exit(1)
  })
  child.on('close', (code) => process.exit(code ?? 1))
}

async function startCommand(msg = 'Starting server...') {
  log.info(msg)
  const actualPort = await startServer(config, log)
  if (actualPort) {
    await healthCommand(false)
    console.log(`\nServer started on port ${actualPort}`)
    console.log(`  Dashboard: http://localhost:${actualPort}`)
    console.log(`  Sign in: node ${config.cliPath} open`)
  } else {
    console.error('Failed to start server')
    process.exit(1)
  }
}

async function stopCommand() {
  await stopServer(config, log)
  log.info('Server stopped')
}

function logsServerCommand() {
  // Pass any extra CLI args (e.g. -f, -n 100) through to docker logs.
  const extraArgs = cliArgs.commands.slice(1)
  const args = ['logs', ...extraArgs, config.containerName]
  const child = spawn('docker', args, { stdio: 'inherit' })
  child.on('error', (err) => {
    console.error(`Failed to run docker logs: ${err.message}`)
    process.exit(1)
  })
  child.on('close', (code) => process.exit(code ?? 0))
}

/**
 * Tail a log file from config.logsDir. Resolves the path itself so the
 * /observe skill doesn't have to probe ~/.claude/plugins/data/... and
 * ~/.observe-ai/... fallbacks.
 */
function logsFileCommand(filename) {
  const path = resolve(config.logsDir, filename)
  if (!existsSync(path)) {
    console.log(`${filename} not found at ${path}`)
    process.exit(0)
  }
  const lines = cliArgs.tailLines ?? 20
  const child = spawn('tail', ['-n', String(lines), path], { stdio: 'inherit' })
  child.on('error', (err) => {
    console.error(`Failed to tail ${path}: ${err.message}`)
    process.exit(1)
  })
  child.on('close', (code) => process.exit(code ?? 0))
}

async function dbResetCommand() {
  const dbPath = `${config.dataDir}/${config.databaseFileName}`

  if (!cliArgs.force) {
    const confirmed = await confirm(`Delete database at ${dbPath}? This cannot be undone. [y/N] `)
    if (!confirmed) {
      console.log('Aborted.')
      process.exit(0)
    }
  }

  const health = await getJson(`${config.apiBaseUrl}/health`, { log })
  const wasRunning = health.status === 200 && health.body?.ok

  if (wasRunning) {
    console.log('Stopping server...')
    await stopServer(config, log)
  }

  const { removed } = removeDatabase(config)
  if (removed.length > 0) {
    console.log(`Deleted: ${removed.join(', ')}`)
  } else {
    console.log('No database files found.')
  }

  if (wasRunning) {
    console.log('Restarting server...')
    await startServer(config, log)
    console.log('Server restarted.')
  }
}

// -- Helpers ------------------------------------------------------

function confirm(prompt) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    rl.question(prompt, (answer) => {
      rl.close()
      resolve(answer.trim().toLowerCase() === 'y')
    })
  })
}

function parseArgs(args) {
  // `logs-server` and `admin` pass their arguments on, so once either is
  // the active command, everything after is captured verbatim.
  const passthroughCommands = new Set(['logs-server', 'admin'])
  const parsed = {
    commands: [],
    baseUrl: null,
    projectSlug: null,
    force: false,
    tailLines: null,
  }
  for (let i = 0; i < args.length; i++) {
    if (parsed.commands.length && passthroughCommands.has(parsed.commands[0])) {
      parsed.commands.push(args[i])
    } else if (args[i] === '--base-url' && args[i + 1]) {
      parsed.baseUrl = args[i + 1]
      i++
    } else if (args[i] === '--project-slug' && args[i + 1]) {
      parsed.projectSlug = args[i + 1]
      i++
    } else if (args[i] === '--force') {
      parsed.force = true
    } else if (args[i] === '-n' && args[i + 1]) {
      const n = parseInt(args[i + 1], 10)
      if (!Number.isNaN(n)) parsed.tailLines = n
      i++
    } else if (!args[i].startsWith('-')) {
      parsed.commands.push(args[i])
    }
  }
  return parsed
}
