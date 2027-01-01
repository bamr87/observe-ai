// app/server/src/config.ts
// Central config for the server. All env var reads happen here.

import { resolve, dirname } from 'path'
import { readFileSync, existsSync } from 'fs'
import { fileURLToPath } from 'url'

const logLevel = (process.env.OBSERVE_AI_LOG_LEVEL || 'info').toLowerCase()

const dataDir = resolve(process.env.OBSERVE_AI_DATA_DIR || '../../data')
const address = (raw: string | undefined) => (raw || '').replace(/\/+$/, '')
const list = (raw: string | undefined) =>
  (raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

/**
 * Translate a path in the data directory to where the operator finds it.
 *
 * In docker the CLI passes `OBSERVE_AI_HOST_DATA_DIR`, an absolute path on the
 * *host* that may be a Windows path (`C:\Users\...`). It is joined as text:
 * POSIX `resolve` would mangle it (upstream issue #21).
 */
export function hostPathOf(
  path: string,
  root = dataDir,
  hostRoot = process.env.OBSERVE_AI_HOST_DATA_DIR,
): string {
  if (!hostRoot || !path.startsWith(root + '/')) return path
  const sep = /^[A-Za-z]:\\/.test(hostRoot) ? '\\' : '/'
  return (
    hostRoot.replace(/[\\/]$/, '') +
    sep +
    path
      .slice(root.length + 1)
      .split('/')
      .join(sep)
  )
}

function detectRuntime(): 'docker' | 'local' {
  const explicit = process.env.OBSERVE_AI_RUNTIME
  if (explicit === 'docker' || explicit === 'local') return explicit
  if (existsSync('/.dockerenv')) return 'docker'
  return 'local'
}

function readVersion(): string {
  const dir = dirname(fileURLToPath(import.meta.url))
  const paths = [
    resolve(dir, '../../../VERSION'), // dev: app/server/src -> root
    resolve(dir, '../../VERSION'), // Docker: /app/server/src -> /app
    '/app/VERSION', // Docker fallback
  ]
  for (const p of paths) {
    try {
      return readFileSync(p, 'utf8').trim()
    } catch {
      continue
    }
  }
  return 'unknown'
}

/** A wrong zone would fail every request that shows a time, so it fails the start. */
function readTimeZone(): string {
  const timeZone = process.env.OBSERVE_AI_TIMEZONE || undefined
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone
  } catch {
    throw new Error(`OBSERVE_AI_TIMEZONE is not a time zone: ${timeZone}`)
  }
}

export const config = {
  apiId: 'observe-ai',
  runtime: detectRuntime(),
  isDev: process.env.OBSERVE_AI_RUNTIME_DEV === '1',
  version: readVersion(),
  port: parseInt(process.env.OBSERVE_AI_SERVER_PORT || '4990', 10),
  // Interface the HTTP/WebSocket server binds to. Inside a container it must be
  // 0.0.0.0 for the published port to reach it, so the image sets that.
  bindHost: process.env.OBSERVE_AI_BIND_HOST || '127.0.0.1',
  // The address people open, when it is not localhost. An https address also
  // turns on Secure cookies and HSTS.
  publicUrl: (process.env.OBSERVE_AI_PUBLIC_URL || '').replace(/\/$/, ''),
  // Further hostnames this server answers to, such as its name on a container
  // network. Loopback and the public URL's host always work.
  allowedHosts: list(process.env.OBSERVE_AI_ALLOWED_HOSTS),
  // Believe X-Forwarded-For and X-Forwarded-Proto. Only behind your own proxy.
  trustProxy: process.env.OBSERVE_AI_TRUST_PROXY === '1',
  maxBodyBytes: parseInt(process.env.OBSERVE_AI_MAX_BODY_BYTES || '10485760', 10),
  maxConnections: parseInt(process.env.OBSERVE_AI_MAX_CONNECTIONS || '2048', 10),
  // Open dashboards of one tenant, each of them a live stream.
  maxStreamsPerTenant: parseInt(process.env.OBSERVE_AI_MAX_STREAMS_PER_TENANT || '200', 10),
  maxOpenStores: parseInt(process.env.OBSERVE_AI_MAX_OPEN_STORES || '64', 10),
  // The zone that /api/insights writes times in and splits days by.
  timeZone: readTimeZone(),
  // What to call the machine a session ran on when the tenant's `hosts` setting
  // does not say.
  hostName: process.env.OBSERVE_AI_HOST_NAME || 'local',
  // Never fetch anything from the internet. Costs then use the cached price
  // list, or show as unknown.
  offline: process.env.OBSERVE_AI_OFFLINE === '1',
  // CORS allowlist. Empty → reflect loopback origins only (same-machine
  // dashboards; the client is served same-origin so this covers normal
  // use). `*` → allow any origin (opt-in). Otherwise an explicit
  // comma-separated allowlist.
  corsAllowedOrigins: list(process.env.OBSERVE_AI_CORS_ORIGINS),
  logLevel,
  verbose: logLevel === 'debug' || logLevel === 'trace',
  // Holds control.db, one directory per tenant, and the model price cache.
  dataDir,
  clientDistPath: process.env.OBSERVE_AI_CLIENT_DIST_PATH || '',
  devClientPort: parseInt(process.env.OBSERVE_AI_DEV_CLIENT_PORT || '5174', 10),

  // DB reset policy: 'allow' = permit, 'deny' = reject, 'backup' (default) = backup then reset
  // Unrecognized values are treated as 'deny' to prevent misconfiguration
  allowDbReset:
    ({ allow: 'allow', backup: 'backup' } as Record<string, 'allow' | 'backup'>)[
      (process.env.OBSERVE_AI_ALLOW_DB_RESET || 'backup').toLowerCase()
    ] ?? ('deny' as const),

  // Stop this long after the last client leaves. Off unless asked for: the
  // plugin's own launcher asks, a shared server must not.
  shutdownDelayMs: parseInt(process.env.OBSERVE_AI_SHUTDOWN_DELAY_MS || '0', 10),
  // Consumer tracker tuning
  consumerTtlMs: 30_000,
  sweepIntervalMs: 10_000,
  startupGraceMs: 60_000,

  // The stores that /api/telemetry reads. Each is optional: an empty address, or
  // one that nobody answers at, turns that part of the answers off.
  telemetry: {
    prometheusUrl: address(process.env.OBSERVE_AI_PROMETHEUS_URL),
    elasticsearchUrl: address(process.env.OBSERVE_AI_ELASTICSEARCH_URL),
    elasticsearchUser: process.env.OBSERVE_AI_ELASTICSEARCH_USER || 'observe_reader',
    elasticsearchPassword: process.env.OBSERVE_AI_ELASTICSEARCH_PASSWORD || '',
    phoenixUrl: address(process.env.OBSERVE_AI_PHOENIX_URL),
    phoenixKey: process.env.OBSERVE_AI_PHOENIX_KEY || '',
    // Read at each request: the stack writes it after this server has started.
    phoenixKeyFile: process.env.OBSERVE_AI_PHOENIX_KEY_FILE || '',
  },

  transcriptStats: {
    enabled: process.env.OBSERVE_AI_TRANSCRIPT_STATS !== '0',
    // Per-agent-class bind-mount bases. The runtime tries each pair when
    // resolving a session's transcript_path; one pair per supported
    // agent class so users can override locations independently
    // (claude can live elsewhere, codex can live elsewhere). Trailing
    // slashes stripped defensively.
    bases: [
      {
        agentClass: 'claude-code' as const,
        host: (process.env.OBSERVE_AI_TRANSCRIPT_CLAUDE_HOST_BASE || '').replace(/\/$/, ''),
        container: (process.env.OBSERVE_AI_TRANSCRIPT_CLAUDE_CONTAINER_BASE || '').replace(
          /\/$/,
          '',
        ),
      },
      {
        agentClass: 'codex' as const,
        host: (process.env.OBSERVE_AI_TRANSCRIPT_CODEX_HOST_BASE || '').replace(/\/$/, ''),
        container: (process.env.OBSERVE_AI_TRANSCRIPT_CODEX_CONTAINER_BASE || '').replace(
          /\/$/,
          '',
        ),
      },
    ],
    // 100 MB safety cap — defensive, not an expected operating point.
    maxFileBytes: 100 * 1024 * 1024,
  },
}
