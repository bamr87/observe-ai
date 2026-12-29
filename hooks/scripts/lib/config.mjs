// hooks/scripts/lib/config.mjs
// Centralized config resolution for Observe AI CLI and MCP server.
// No dependencies - uses only Node.js built-ins.

import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { ALL_CALLBACK_HANDLERS } from './callbacks.mjs'
import {
  resolvePluginDataDir,
  readServerPortFile,
  readVersionFile,
  ensureLocalDataDirs,
} from './fs.mjs'

// Absolute path to root of this project, where the plugin is installed
const installDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../')

/**
 * Returns shared config. Accepts optional CLI overrides.
 */
export function getConfig(overrides = {}) {
  /** Name of plugin to use for validating CLAUDE_PLUGIN_* env vars at runtime */
  const pluginName = 'observe-ai'
  /** True when claude is running the scripts as via plugin hooks or mcp */
  const isPlugin = !!process.env.CLAUDE_PLUGIN_DATA

  /** Runtime used by start scripts: docker | local | dev */
  const runtime = overrides.runtime || process.env.OBSERVE_AI_RUNTIME || 'docker'
  /** True when running in dev mode (hot reload, vite client) */
  const isDevRuntime = runtime === 'dev'
  /** Shutdown delay in ms. 0 or negative disables auto-shutdown. Default 30s. */
  const shutdownDelayMs = parseInt(
    overrides.shutdownDelayMs || process.env.OBSERVE_AI_SHUTDOWN_DELAY_MS || '30000',
    10,
  )

  const homeDir = process.env.HOME || ''
  const pluginDataDir = process.env.CLAUDE_PLUGIN_DATA

  const serverPortFileName = 'server-port'

  // Mini config to pass to resolvePluginDataDir and readVersionFile
  const tmpConfig = {
    installDir,
    pluginName,
    pluginDataDir,
    homeDir,
    serverPortFileName,
  }

  // Resolve the data root dir.
  //
  // Order of precedence:
  //   1. OBSERVE_AI_LOCAL_DATA_ROOT — explicit user override.
  //   2. CLAUDE_PLUGIN_DATA (validated via resolvePluginDataDir) — we're
  //      running as a Claude plugin. resolvePluginDataDir defends against
  //      a Claude Code bug where CLAUDE_PLUGIN_DATA can point at the
  //      wrong plugin during skill invocations (commit 486e7eb).
  //   3. ~/.<pluginName> — stable per-user fallback for non-Claude
  //      runtimes (Codex, manual CLI, dev) so we never store the DB
  //      under the version-scoped install/cache dir (the bug that #17
  //      fixed).
  //
  // If none of the above applies (no HOME, no plugin context, no
  // override) we throw rather than falling back to installDir/data —
  // that path lives under the version-scoped plugin cache and would
  // silently reintroduce #17.
  const userDataRoot = overrides.localDataRootDir || process.env.OBSERVE_AI_LOCAL_DATA_ROOT

  let localDataRootDir
  if (userDataRoot) {
    localDataRootDir = userDataRoot
  } else {
    const claudePluginPath = resolvePluginDataDir(tmpConfig)
    if (claudePluginPath) {
      localDataRootDir = claudePluginPath
    } else if (homeDir) {
      localDataRootDir = resolve(homeDir, `.${pluginName}`)
    } else {
      throw new Error(
        'Cannot resolve data dir: HOME is not set, no CLAUDE_PLUGIN_DATA, ' +
          'and OBSERVE_AI_LOCAL_DATA_ROOT is not set.',
      )
    }
  }

  const dataDir = `${localDataRootDir}/data`

  const serverPortFile = `${localDataRootDir}/${serverPortFileName}`
  const serverPort = overrides.serverPort || process.env.OBSERVE_AI_SERVER_PORT || '4990'
  const savedPort = readServerPortFile(serverPortFile)
  const customApiBaseUrl = overrides.baseUrl || process.env.OBSERVE_AI_API_BASE_URL || null
  const apiBaseUrl =
    customApiBaseUrl ||
    (savedPort ? `http://127.0.0.1:${savedPort}/api` : `http://127.0.0.1:${serverPort}/api`)
  const baseOrigin = new URL(apiBaseUrl).origin
  const version = readVersionFile(tmpConfig)
  const dockerImage =
    process.env.OBSERVE_AI_DOCKER_IMAGE ||
    `ghcr.io/bash-365/observe-ai:${version ? `v${version}` : 'latest'}`

  // Notification trigger list. Three states — preserve the distinction:
  //   undefined  → agent-lib falls back to its default (['Notification'])
  //   []         → user opted out of all bells (explicit empty env var)
  //   [names...] → explicit list
  const rawNotificationOnEvents = process.env.OBSERVE_AI_NOTIFICATION_ON_EVENTS
  const notificationOnEvents =
    rawNotificationOnEvents === undefined
      ? undefined
      : rawNotificationOnEvents
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)

  const allowedCallbacksRaw = (process.env.OBSERVE_AI_ALLOW_LOCAL_CALLBACKS ?? 'all').trim()
  const allowedCallbacks = new Set(
    allowedCallbacksRaw.toLowerCase() === 'all'
      ? ALL_CALLBACK_HANDLERS
      : allowedCallbacksRaw
          .split(',')
          .map((s) => s.trim())
          .filter((s) => ALL_CALLBACK_HANDLERS.includes(s)),
  )

  // SELinux volume relabeling for docker bind mounts. On SELinux hosts the
  // bind-mounted data dir keeps its host label (user_home_t), which the
  // confined container can't write to, so the sqlite DB open fails with
  // SQLITE_CANTOPEN and the server never starts (GitHub issue #20). The `z`
  // mount option relabels the dir to the shared container-accessible type.
  //
  // Default 'auto': detect via selinuxfs (present on enforcing AND permissive
  // hosts; absent on non-SELinux systems and Docker Desktop / Mac / Windows /
  // WSL, so the option is never emitted there). OBSERVE_AI_SELINUX_RELABEL
  // forces it on/off — e.g. off for users who don't want their ~/.claude and
  // ~/.codex transcript dirs relabeled.
  const selinuxRelabelSetting = (
    overrides.selinuxRelabel ??
    process.env.OBSERVE_AI_SELINUX_RELABEL ??
    'auto'
  )
    .toString()
    .trim()
    .toLowerCase()
  const selinuxRelabel =
    selinuxRelabelSetting === '' || selinuxRelabelSetting === 'auto'
      ? existsSync('/sys/fs/selinux')
      : ['1', 'true', 'on', 'yes'].includes(selinuxRelabelSetting)

  return {
    pluginName,
    isPlugin,
    pluginDataDir, // Only set when running as a plugin
    installDir,
    homeDir,

    runtime,
    isDevRuntime,
    shutdownDelayMs,

    serverPort,
    serverPortFile,
    serverPortFileName,
    /**
     * Host interface the server is published on. Loopback by default so the
     * unauthenticated dashboard/WebSocket is not exposed beyond the local
     * machine (GitHub issue #22). Set OBSERVE_AI_BIND=0.0.0.0 to allow
     * LAN access. In docker this is the host side of the `-p` mapping; in
     * local/dev it's passed to the server as the listen host.
     */
    serverBindHost: overrides.bindHost || process.env.OBSERVE_AI_BIND || '127.0.0.1',
    /**
     * Raw OBSERVE_AI_CORS_ORIGINS value: a comma-separated allowlist, or
     * `*` to allow any origin. Empty/unset → the server defaults to
     * reflecting loopback origins only. Passed through to the server env.
     */
    corsOrigins: overrides.corsOrigins || process.env.OBSERVE_AI_CORS_ORIGINS || '',
    apiBaseUrl,
    hasCustomApiUrl: !!customApiBaseUrl,
    baseOrigin,
    localDataRootDir,
    clientPort:
      process.env.OBSERVE_AI_DEV_CLIENT_PORT || (runtime === 'dev' ? '5174' : serverPort),

    agentClass: overrides.agentClass || process.env.OBSERVE_AI_AGENT_CLASS || 'claude-code',

    /**
     * Hook events that should stamp `meta.isNotification: true` on the
     * outgoing envelope. `undefined` = agent-lib default. Empty array =
     * explicit opt-out (no bells). See docs/ENVIRONMENT.md.
     */
    notificationOnEvents,

    cliPath: resolve(installDir, './hooks/scripts/observe_cli.mjs'),
    logLevel: (overrides.logLevel || process.env.OBSERVE_AI_LOG_LEVEL || 'warn').toLowerCase(),
    logsDir: resolve(installDir, process.env.OBSERVE_AI_LOGS_DIR || `${localDataRootDir}/logs`),

    /** Allowed server callbacks array */
    allowedCallbacks,

    projectSlug: overrides.projectSlug || process.env.OBSERVE_AI_PROJECT_SLUG || null,
    containerName:
      overrides.containerName ||
      process.env.OBSERVE_AI_DOCKER_CONTAINER_NAME ||
      'observe-ai',
    dockerImage,

    /* Local dir used to store sqlite database */
    dataDir,
    databaseFileName: 'observe.db',

    API_ID: 'observe-ai',
    dockerLabel: 'observe-ai.managed',
    /** True when docker bind mounts should carry the SELinux `z` relabel option (issue #20). */
    selinuxRelabel,
    expectedVersion: version,

    /** Max ms to wait for server startup in hook-autostart before returning a timeout message */
    hookStartupTimeout: parseInt(process.env.OBSERVE_AI_HOOK_STARTUP_TIMEOUT || '30000', 10),

    /**
     * Maximum base64-encoded image data size (in chars) kept in the
     * tool_response payload sent to the server. Images larger than
     * this are replaced with '[REDACTED]' before the event is POSTed,
     * so huge screenshots (MCP devtools take_screenshot, etc.) don't
     * balloon the event DB. Set to 0 to disable redaction entirely.
     */
    maxImageDataChars: parseInt(
      overrides.maxImageDataChars || process.env.OBSERVE_AI_MAX_IMAGE_DATA_CHARS || '50000',
      10,
    ),

    /* Test harness only — skip `docker pull` when image is pre-loaded. See docs/plans/_queued/spec-fresh-install-test-harness.md */
    testSkipPull: overrides.testSkipPull || process.env.OBSERVE_AI_TEST_SKIP_PULL === '1',

    /** When true, the server exposes /api/sessions/:id/transcript-stats and (in docker mode) the container bind-mounts each agent class's session dir read-only. On by default; set to '0' to disable. */
    transcriptStatsEnabled: process.env.OBSERVE_AI_TRANSCRIPT_STATS !== '0',

    /**
     * Host paths to bind-mount when transcript stats are enabled. One
     * pair per agent class. Defaults assume the standard CLI install
     * locations (~/.claude/projects, ~/.codex/sessions). Users with
     * non-standard installs can override either via env vars.
     */
    transcriptClaudeHost:
      process.env.OBSERVE_AI_TRANSCRIPT_CLAUDE_HOST_BASE ||
      resolve(homeDir, '.claude/projects'),
    transcriptCodexHost:
      process.env.OBSERVE_AI_TRANSCRIPT_CODEX_HOST_BASE || resolve(homeDir, '.codex/sessions'),

    serverPortFile,

    installDir,
  }
}

/**
 * Returns env vars for the server process, matching what docker-compose
 * and docker.mjs pass to the container. Use with spawn/exec env overrides.
 */
export function getServerEnv(config) {
  const isDocker = config.runtime === 'docker'

  return {
    OBSERVE_AI_SERVER_PORT: isDocker ? '4990' : config.serverPort,
    OBSERVE_AI_DB_PATH: isDocker
      ? `/data/${config.databaseFileName}`
      : resolve(config.dataDir, config.databaseFileName),
    // Host-side bind mount target for the DB. In docker mode the server
    // surfaces this in /api/health so the dashboard can show the user
    // where the DB lives on their machine, not /data/observe.db inside
    // the container. Unset in local mode (DB_PATH already is the host
    // path) — server falls back to DB_PATH.
    OBSERVE_AI_HOST_DB_PATH: isDocker ? resolve(config.dataDir, config.databaseFileName) : '',
    OBSERVE_AI_CLIENT_DIST_PATH: config.isDevRuntime
      ? '' // vite dev server serves the client
      : isDocker
        ? '/app/client/dist'
        : resolve(config.installDir, 'app/client/dist'),
    OBSERVE_AI_LOG_LEVEL: config.logLevel,
    OBSERVE_AI_RUNTIME: isDocker ? 'docker' : 'local',
    // Interface the server binds to. In docker the container must listen on
    // 0.0.0.0 — the host-side `-p ${bindHost}:...` mapping is what enforces
    // the loopback boundary. In local/dev the server binds the configured
    // host directly, defaulting to loopback. See GitHub issue #22.
    OBSERVE_AI_BIND_HOST: isDocker ? '0.0.0.0' : config.serverBindHost,
    OBSERVE_AI_RUNTIME_DEV: config.isDevRuntime ? '1' : '',
    OBSERVE_AI_SHUTDOWN_DELAY_MS: String(config.shutdownDelayMs),
    ...(config.isDevRuntime && { OBSERVE_AI_DEV_CLIENT_PORT: config.clientPort }),
    OBSERVE_AI_STORAGE_ADAPTER: 'sqlite',
    OBSERVE_AI_TRANSCRIPT_STATS: config.transcriptStatsEnabled ? '1' : '0',
    // Per-agent-class bind mounts. Host paths are user-overridable (in
    // case CLI install lives somewhere non-default); container paths
    // are fixed because docker.mjs only knows to mount these specific
    // container-side locations.
    OBSERVE_AI_TRANSCRIPT_CLAUDE_HOST_BASE:
      isDocker && config.transcriptStatsEnabled ? config.transcriptClaudeHost : '',
    OBSERVE_AI_TRANSCRIPT_CLAUDE_CONTAINER_BASE:
      isDocker && config.transcriptStatsEnabled ? '/host/.claude/projects' : '',
    OBSERVE_AI_TRANSCRIPT_CODEX_HOST_BASE:
      isDocker && config.transcriptStatsEnabled ? config.transcriptCodexHost : '',
    OBSERVE_AI_TRANSCRIPT_CODEX_CONTAINER_BASE:
      isDocker && config.transcriptStatsEnabled ? '/host/.codex/sessions' : '',
    // Only forward the CORS allowlist when the user set one; otherwise leave
    // it unset so the server applies its loopback-reflect default.
    ...(config.corsOrigins ? { OBSERVE_AI_CORS_ORIGINS: config.corsOrigins } : {}),
  }
}

/**
 * Returns env vars for the client dev server / build. Used by vite.config.ts
 * for the dev proxy target and dev server port.
 */
export function getClientEnv(config) {
  return {
    OBSERVE_AI_SERVER_PORT: config.serverPort,
    OBSERVE_AI_DEV_CLIENT_PORT: process.env.OBSERVE_AI_DEV_CLIENT_PORT || '5174',
  }
}

/**
 * Create the local data dirs. Called from start.mjs and docker.mjs before the
 * server is launched. A database from the upstream tool is never picked up on
 * its own; `observe-ai import` brings one in (docs/MIGRATING.md).
 */
export function initLocalDataDirs(config) {
  ensureLocalDataDirs(config)
}
