// test/config.test.mjs
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Snapshot and restore all env vars we touch
const envKeys = [
  // HOME is overridden per-test to isolate from any real ~/.claude/plugins
  // install on the dev machine — resolvePluginDataDir probes the filesystem.
  'HOME',
  'CLAUDE_PLUGIN_DATA',
  'OBSERVE_AI_SERVER_PORT',
  'OBSERVE_AI_API_BASE_URL',
  'OBSERVE_AI_PROJECT_SLUG',
  'OBSERVE_AI_DOCKER_CONTAINER_NAME',
  'OBSERVE_AI_DOCKER_IMAGE',
  'OBSERVE_AI_LOGS_DIR',
  'OBSERVE_AI_LOG_LEVEL',
  'OBSERVE_AI_TEST_SKIP_PULL',
  'OBSERVE_AI_LOCAL_DATA_ROOT',
  'OBSERVE_AI_RUNTIME',
  'OBSERVE_AI_DEV_CLIENT_PORT',
  'OBSERVE_AI_ALLOW_LOCAL_CALLBACKS',
  'OBSERVE_AI_HOOK_STARTUP_TIMEOUT',
  'OBSERVE_AI_NOTIFICATION_ON_EVENTS',
  'OBSERVE_AI_BIND',
  'OBSERVE_AI_CORS_ORIGINS',
  'OBSERVE_AI_SELINUX_RELABEL',
]

let savedEnv
let tmpHome

beforeEach(() => {
  savedEnv = {}
  for (const k of envKeys) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
  tmpHome = mkdtempSync(join(tmpdir(), 'observe-ai-test-home-'))
  process.env.HOME = tmpHome
})

afterEach(() => {
  for (const k of envKeys) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  if (tmpHome) {
    rmSync(tmpHome, { recursive: true, force: true })
    tmpHome = null
  }
})

// Dynamic import to pick up env changes (module is stateless via getConfig())
async function loadConfig(overrides) {
  const mod = await import('../../../../hooks/scripts/lib/config.mjs')
  return mod.getConfig(overrides)
}

async function loadModule() {
  return await import('../../../../hooks/scripts/lib/config.mjs')
}

describe('config', () => {
  // --- Core defaults ---

  it('defaults serverPort to 4990', async () => {
    const cfg = await loadConfig()
    expect(cfg.serverPort).toBe('4990')
  })

  it('uses OBSERVE_AI_SERVER_PORT env var', async () => {
    process.env.OBSERVE_AI_SERVER_PORT = '9999'
    const cfg = await loadConfig()
    expect(cfg.serverPort).toBe('9999')
  })

  it('accepts serverPort via overrides', async () => {
    const cfg = await loadConfig({ serverPort: '8888' })
    expect(cfg.serverPort).toBe('8888')
  })

  it('defaults containerName to observe-ai', async () => {
    const cfg = await loadConfig()
    expect(cfg.containerName).toBe('observe-ai')
  })

  it('reads OBSERVE_AI_DOCKER_CONTAINER_NAME', async () => {
    process.env.OBSERVE_AI_DOCKER_CONTAINER_NAME = 'custom-container'
    const cfg = await loadConfig()
    expect(cfg.containerName).toBe('custom-container')
  })

  it('accepts containerName via overrides', async () => {
    const cfg = await loadConfig({ containerName: 'override-container' })
    expect(cfg.containerName).toBe('override-container')
  })

  it('defaults API_ID to observe-ai', async () => {
    const cfg = await loadConfig()
    expect(cfg.API_ID).toBe('observe-ai')
  })

  it('defaults pluginName to observe-ai', async () => {
    const cfg = await loadConfig()
    expect(cfg.pluginName).toBe('observe-ai')
  })

  it('exposes installDir as an absolute path', async () => {
    const cfg = await loadConfig()
    expect(cfg.installDir.startsWith('/')).toBe(true)
  })

  // --- Runtime ---

  it('defaults runtime to docker', async () => {
    const cfg = await loadConfig()
    expect(cfg.runtime).toBe('docker')
  })

  it('reads OBSERVE_AI_RUNTIME env var', async () => {
    process.env.OBSERVE_AI_RUNTIME = 'local'
    const cfg = await loadConfig()
    expect(cfg.runtime).toBe('local')
  })

  it('accepts runtime via overrides', async () => {
    const cfg = await loadConfig({ runtime: 'dev' })
    expect(cfg.runtime).toBe('dev')
  })

  // --- Server bind host (issue #22) ---

  it('defaults serverBindHost to loopback', async () => {
    const cfg = await loadConfig()
    expect(cfg.serverBindHost).toBe('127.0.0.1')
  })

  it('reads OBSERVE_AI_BIND', async () => {
    process.env.OBSERVE_AI_BIND = '0.0.0.0'
    const cfg = await loadConfig()
    expect(cfg.serverBindHost).toBe('0.0.0.0')
  })

  it('accepts bindHost via overrides', async () => {
    const cfg = await loadConfig({ bindHost: '192.168.1.5' })
    expect(cfg.serverBindHost).toBe('192.168.1.5')
  })

  // --- CORS origins (issue #22) ---

  it('defaults corsOrigins to empty', async () => {
    const cfg = await loadConfig()
    expect(cfg.corsOrigins).toBe('')
  })

  it('reads OBSERVE_AI_CORS_ORIGINS', async () => {
    process.env.OBSERVE_AI_CORS_ORIGINS = 'https://a.example,https://b.example'
    const cfg = await loadConfig()
    expect(cfg.corsOrigins).toBe('https://a.example,https://b.example')
  })

  // --- SELinux relabel (issue #20) ---

  it('resolves selinuxRelabel to a boolean by default (auto-detect)', async () => {
    const cfg = await loadConfig()
    expect(typeof cfg.selinuxRelabel).toBe('boolean')
  })

  it('forces selinuxRelabel on via OBSERVE_AI_SELINUX_RELABEL', async () => {
    for (const v of ['1', 'true', 'on', 'yes']) {
      process.env.OBSERVE_AI_SELINUX_RELABEL = v
      const cfg = await loadConfig()
      expect(cfg.selinuxRelabel).toBe(true)
    }
  })

  it('forces selinuxRelabel off via OBSERVE_AI_SELINUX_RELABEL (overrides detection)', async () => {
    for (const v of ['0', 'false', 'off']) {
      process.env.OBSERVE_AI_SELINUX_RELABEL = v
      const cfg = await loadConfig()
      expect(cfg.selinuxRelabel).toBe(false)
    }
  })

  it('accepts selinuxRelabel via overrides', async () => {
    expect((await loadConfig({ selinuxRelabel: 'on' })).selinuxRelabel).toBe(true)
    expect((await loadConfig({ selinuxRelabel: 'off' })).selinuxRelabel).toBe(false)
  })

  // --- isPlugin ---

  it('sets isPlugin false when CLAUDE_PLUGIN_DATA is unset', async () => {
    const cfg = await loadConfig()
    expect(cfg.isPlugin).toBe(false)
  })

  it('sets isPlugin true when CLAUDE_PLUGIN_DATA is set', async () => {
    process.env.CLAUDE_PLUGIN_DATA = '/some/plugin/data/observe-ai'
    const cfg = await loadConfig()
    expect(cfg.isPlugin).toBe(true)
  })

  // --- Data directories ---

  it('derives dataDir as localDataRootDir/data', async () => {
    const cfg = await loadConfig()
    expect(cfg.dataDir).toBe(`${cfg.localDataRootDir}/data`)
  })

  it('uses OBSERVE_AI_LOCAL_DATA_ROOT when set', async () => {
    process.env.OBSERVE_AI_LOCAL_DATA_ROOT = '/custom/root'
    const cfg = await loadConfig()
    expect(cfg.localDataRootDir).toBe('/custom/root')
  })

  it('accepts localDataRootDir via overrides', async () => {
    const cfg = await loadConfig({ localDataRootDir: '/override/root' })
    expect(cfg.localDataRootDir).toBe('/override/root')
  })

  it('uses CLAUDE_PLUGIN_DATA for localDataRootDir when set correctly', async () => {
    process.env.CLAUDE_PLUGIN_DATA = '/plugin/dir/observe-ai'
    const cfg = await loadConfig()
    expect(cfg.localDataRootDir).toBe('/plugin/dir/observe-ai')
    expect(cfg.dataDir).toBe('/plugin/dir/observe-ai/data')
    expect(cfg.logsDir).toBe('/plugin/dir/observe-ai/logs')
    expect(cfg.serverPortFile).toBe('/plugin/dir/observe-ai/server-port')
  })

  it('falls back to $HOME/.observe-ai when CLAUDE_PLUGIN_DATA points to wrong plugin', async () => {
    process.env.CLAUDE_PLUGIN_DATA = '/plugin/some-other-plugin/data'
    const cfg = await loadConfig()
    expect(cfg.localDataRootDir).toBe(`${process.env.HOME}/.observe-ai`)
  })

  it('defaults localDataRootDir to $HOME/.observe-ai when not a plugin', async () => {
    // Pre-fix this fell back to installDir/data, which lives under the
    // version-scoped plugin cache dir and gets orphaned on every plugin
    // upgrade — see GitHub issue #17. The stable per-user path survives.
    const cfg = await loadConfig()
    expect(cfg.localDataRootDir).toBe(`${process.env.HOME}/.observe-ai`)
  })

  // --- Logs ---

  it('derives logsDir from localDataRootDir', async () => {
    const cfg = await loadConfig()
    expect(cfg.logsDir).toBe(`${cfg.localDataRootDir}/logs`)
  })

  it('prefers OBSERVE_AI_LOGS_DIR over localDataRootDir', async () => {
    process.env.OBSERVE_AI_LOGS_DIR = '/custom/logs'
    const cfg = await loadConfig()
    expect(cfg.logsDir).toBe('/custom/logs')
  })

  // --- Log level ---

  it('defaults logLevel to warn', async () => {
    const cfg = await loadConfig()
    expect(cfg.logLevel).toBe('warn')
  })

  it('reads OBSERVE_AI_LOG_LEVEL', async () => {
    process.env.OBSERVE_AI_LOG_LEVEL = 'trace'
    const cfg = await loadConfig()
    expect(cfg.logLevel).toBe('trace')
  })

  it('lowercases logLevel', async () => {
    process.env.OBSERVE_AI_LOG_LEVEL = 'DEBUG'
    const cfg = await loadConfig()
    expect(cfg.logLevel).toBe('debug')
  })

  it('accepts logLevel via overrides', async () => {
    const cfg = await loadConfig({ logLevel: 'trace' })
    expect(cfg.logLevel).toBe('trace')
  })

  // --- Client port ---

  it('defaults clientPort to serverPort when not dev mode', async () => {
    const cfg = await loadConfig()
    expect(cfg.clientPort).toBe(cfg.serverPort)
  })

  it('defaults clientPort to 5174 in dev mode', async () => {
    const cfg = await loadConfig({ runtime: 'dev' })
    expect(cfg.clientPort).toBe('5174')
  })

  it('reads OBSERVE_AI_DEV_CLIENT_PORT', async () => {
    process.env.OBSERVE_AI_DEV_CLIENT_PORT = '3000'
    const cfg = await loadConfig()
    expect(cfg.clientPort).toBe('3000')
  })

  // --- Docker image ---

  it('constructs dockerImage from version', async () => {
    const cfg = await loadConfig()
    if (cfg.expectedVersion) {
      expect(cfg.dockerImage).toBe(`ghcr.io/bash-365/observe-ai:v${cfg.expectedVersion}`)
    } else {
      expect(cfg.dockerImage).toBe('ghcr.io/bash-365/observe-ai:latest')
    }
  })

  it('prefers OBSERVE_AI_DOCKER_IMAGE env var', async () => {
    process.env.OBSERVE_AI_DOCKER_IMAGE = 'custom:image'
    const cfg = await loadConfig()
    expect(cfg.dockerImage).toBe('custom:image')
  })

  // --- Docker label ---

  it('exposes the docker label', async () => {
    const cfg = await loadConfig()
    expect(cfg.dockerLabel).toBe('observe-ai.managed')
  })

  // --- Test skip pull ---

  it('defaults testSkipPull to false', async () => {
    const cfg = await loadConfig()
    expect(cfg.testSkipPull).toBe(false)
  })

  it('sets testSkipPull true when OBSERVE_AI_TEST_SKIP_PULL=1', async () => {
    process.env.OBSERVE_AI_TEST_SKIP_PULL = '1'
    const cfg = await loadConfig()
    expect(cfg.testSkipPull).toBe(true)
  })

  it('accepts testSkipPull via overrides', async () => {
    const cfg = await loadConfig({ testSkipPull: true })
    expect(cfg.testSkipPull).toBe(true)
  })

  // --- API URL ---

  it('derives apiBaseUrl from serverPort', async () => {
    const cfg = await loadConfig()
    expect(cfg.apiBaseUrl).toBe(`http://127.0.0.1:${cfg.serverPort}/api`)
  })

  it('prefers OBSERVE_AI_API_BASE_URL env var', async () => {
    process.env.OBSERVE_AI_API_BASE_URL = 'http://custom:9999/api'
    const cfg = await loadConfig()
    expect(cfg.apiBaseUrl).toBe('http://custom:9999/api')
  })

  it('accepts baseUrl via overrides', async () => {
    const cfg = await loadConfig({ baseUrl: 'http://override:8888/api' })
    expect(cfg.apiBaseUrl).toBe('http://override:8888/api')
  })

  it('derives baseOrigin from apiBaseUrl', async () => {
    const cfg = await loadConfig()
    expect(cfg.baseOrigin).toBe(`http://127.0.0.1:${cfg.serverPort}`)
  })

  // --- hasCustomApiUrl ---

  it('sets hasCustomApiUrl false when using default', async () => {
    const cfg = await loadConfig()
    expect(cfg.hasCustomApiUrl).toBe(false)
  })

  it('sets hasCustomApiUrl true when OBSERVE_AI_API_BASE_URL is set', async () => {
    process.env.OBSERVE_AI_API_BASE_URL = 'http://remote:9999/api'
    const cfg = await loadConfig()
    expect(cfg.hasCustomApiUrl).toBe(true)
  })

  it('sets hasCustomApiUrl true when baseUrl override is provided', async () => {
    const cfg = await loadConfig({ baseUrl: 'http://override:8888/api' })
    expect(cfg.hasCustomApiUrl).toBe(true)
  })

  // --- hookStartupTimeout ---

  it('defaults hookStartupTimeout to 30000', async () => {
    const cfg = await loadConfig()
    expect(cfg.hookStartupTimeout).toBe(30000)
  })

  it('reads OBSERVE_AI_HOOK_STARTUP_TIMEOUT', async () => {
    process.env.OBSERVE_AI_HOOK_STARTUP_TIMEOUT = '10000'
    const cfg = await loadConfig()
    expect(cfg.hookStartupTimeout).toBe(10000)
  })

  it('parses hookStartupTimeout as integer', async () => {
    process.env.OBSERVE_AI_HOOK_STARTUP_TIMEOUT = '5000'
    const cfg = await loadConfig()
    expect(cfg.hookStartupTimeout).toBe(5000)
    expect(Number.isInteger(cfg.hookStartupTimeout)).toBe(true)
  })

  // --- Callbacks ---

  it('defaults allowedCallbacks to all handlers', async () => {
    const cfg = await loadConfig()
    expect(cfg.allowedCallbacks.has('getSessionInfo')).toBe(true)
  })

  it('restricts allowedCallbacks from env var', async () => {
    process.env.OBSERVE_AI_ALLOW_LOCAL_CALLBACKS = 'getSessionInfo'
    const cfg = await loadConfig()
    expect(cfg.allowedCallbacks.size).toBe(1)
    expect(cfg.allowedCallbacks.has('getSessionInfo')).toBe(true)
  })

  it('filters out unknown callback names', async () => {
    process.env.OBSERVE_AI_ALLOW_LOCAL_CALLBACKS = 'getSessionInfo,nonexistent'
    const cfg = await loadConfig()
    expect(cfg.allowedCallbacks.size).toBe(1)
  })

  // --- Project slug ---

  it('defaults projectSlug to null', async () => {
    const cfg = await loadConfig()
    expect(cfg.projectSlug).toBeNull()
  })

  it('reads OBSERVE_AI_PROJECT_SLUG', async () => {
    process.env.OBSERVE_AI_PROJECT_SLUG = 'my-project'
    const cfg = await loadConfig()
    expect(cfg.projectSlug).toBe('my-project')
  })

  it('accepts projectSlug via overrides', async () => {
    const cfg = await loadConfig({ projectSlug: 'override-slug' })
    expect(cfg.projectSlug).toBe('override-slug')
  })

  describe('notificationOnEvents', () => {
    it('returns undefined when env var is unset', async () => {
      const cfg = await loadConfig()
      expect(cfg.notificationOnEvents).toBeUndefined()
    })

    it('returns an empty array when env var is set to empty string', async () => {
      process.env.OBSERVE_AI_NOTIFICATION_ON_EVENTS = ''
      const cfg = await loadConfig()
      expect(cfg.notificationOnEvents).toEqual([])
    })

    it('parses a single name', async () => {
      process.env.OBSERVE_AI_NOTIFICATION_ON_EVENTS = 'Notification'
      const cfg = await loadConfig()
      expect(cfg.notificationOnEvents).toEqual(['Notification'])
    })

    it('parses a comma-separated list and trims whitespace', async () => {
      process.env.OBSERVE_AI_NOTIFICATION_ON_EVENTS = 'Notification, Stop ,  SubagentStop'
      const cfg = await loadConfig()
      expect(cfg.notificationOnEvents).toEqual(['Notification', 'Stop', 'SubagentStop'])
    })

    it('filters out blanks from separator-only input', async () => {
      process.env.OBSERVE_AI_NOTIFICATION_ON_EVENTS = ' , ,  '
      const cfg = await loadConfig()
      expect(cfg.notificationOnEvents).toEqual([])
    })
  })
})

describe('getServerEnv', () => {
  it('uses container paths for docker runtime', async () => {
    const mod = await loadModule()
    const cfg = mod.getConfig({ runtime: 'docker' })
    const env = mod.getServerEnv(cfg)

    expect(env.OBSERVE_AI_SERVER_PORT).toBe('4990')
    expect(env.OBSERVE_AI_DB_PATH).toBe('/data/observe.db')
    expect(env.OBSERVE_AI_CLIENT_DIST_PATH).toBe('/app/client/dist')
    expect(env.OBSERVE_AI_RUNTIME).toBe('docker')
    expect(env.OBSERVE_AI_STORAGE_ADAPTER).toBe('sqlite')
  })

  it('sets HOST_DB_PATH to the host bind mount target in docker', async () => {
    const mod = await loadModule()
    const cfg = mod.getConfig({ runtime: 'docker' })
    const env = mod.getServerEnv(cfg)

    expect(env.OBSERVE_AI_HOST_DB_PATH).toBe(`${cfg.dataDir}/observe.db`)
    // Container-side DB_PATH is unchanged.
    expect(env.OBSERVE_AI_DB_PATH).toBe('/data/observe.db')
  })

  it('uses host paths for local runtime', async () => {
    const mod = await loadModule()
    const cfg = mod.getConfig({ runtime: 'local' })
    const env = mod.getServerEnv(cfg)

    expect(env.OBSERVE_AI_SERVER_PORT).toBe(cfg.serverPort)
    expect(env.OBSERVE_AI_DB_PATH).toContain(cfg.dataDir)
    expect(env.OBSERVE_AI_DB_PATH).toContain('observe.db')
    expect(env.OBSERVE_AI_CLIENT_DIST_PATH).toContain('app/client/dist')
    expect(env.OBSERVE_AI_CLIENT_DIST_PATH).toContain(cfg.installDir)
    expect(env.OBSERVE_AI_RUNTIME).toBe('local')
    // In local mode the server falls back to DB_PATH, so HOST_DB_PATH
    // is left empty to keep the env minimal.
    expect(env.OBSERVE_AI_HOST_DB_PATH).toBe('')
  })

  it('sets empty CLIENT_DIST_PATH and RUNTIME_DEV for dev runtime', async () => {
    const mod = await loadModule()
    const cfg = mod.getConfig({ runtime: 'dev' })
    const env = mod.getServerEnv(cfg)

    expect(env.OBSERVE_AI_SERVER_PORT).toBe(cfg.serverPort)
    expect(env.OBSERVE_AI_CLIENT_DIST_PATH).toBe('')
    expect(env.OBSERVE_AI_RUNTIME).toBe('local')
    expect(env.OBSERVE_AI_RUNTIME_DEV).toBe('1')
    expect(env.OBSERVE_AI_SHUTDOWN_DELAY_MS).toBe(String(cfg.shutdownDelayMs))
  })

  // --- Bind host + CORS passthrough (issue #22) ---

  it('binds the container to 0.0.0.0 in docker (host -p enforces loopback)', async () => {
    const mod = await loadModule()
    const env = mod.getServerEnv(mod.getConfig({ runtime: 'docker' }))
    expect(env.OBSERVE_AI_BIND_HOST).toBe('0.0.0.0')
  })

  it('binds the configured host directly in local mode', async () => {
    const mod = await loadModule()
    const env = mod.getServerEnv(mod.getConfig({ runtime: 'local' }))
    expect(env.OBSERVE_AI_BIND_HOST).toBe('127.0.0.1')
  })

  it('forwards OBSERVE_AI_BIND to the local listen host', async () => {
    process.env.OBSERVE_AI_BIND = '0.0.0.0'
    const mod = await loadModule()
    const env = mod.getServerEnv(mod.getConfig({ runtime: 'local' }))
    expect(env.OBSERVE_AI_BIND_HOST).toBe('0.0.0.0')
  })

  it('omits the CORS allowlist env when unset', async () => {
    const mod = await loadModule()
    const env = mod.getServerEnv(mod.getConfig({ runtime: 'docker' }))
    expect(env.OBSERVE_AI_CORS_ORIGINS).toBeUndefined()
  })

  it('forwards the CORS allowlist env when set', async () => {
    process.env.OBSERVE_AI_CORS_ORIGINS = 'https://a.example,https://b.example'
    const mod = await loadModule()
    const env = mod.getServerEnv(mod.getConfig({ runtime: 'docker' }))
    expect(env.OBSERVE_AI_CORS_ORIGINS).toBe('https://a.example,https://b.example')
  })

  it('always includes log level and storage adapter', async () => {
    const mod = await loadModule()
    for (const runtime of ['docker', 'local', 'dev']) {
      const cfg = mod.getConfig({ runtime })
      const env = mod.getServerEnv(cfg)
      expect(env.OBSERVE_AI_LOG_LEVEL).toBe(cfg.logLevel)
      expect(env.OBSERVE_AI_STORAGE_ADAPTER).toBe('sqlite')
    }
  })
})

describe('getClientEnv', () => {
  it('returns server port and client port', async () => {
    const mod = await loadModule()
    const cfg = mod.getConfig()
    const env = mod.getClientEnv(cfg)

    expect(env.OBSERVE_AI_SERVER_PORT).toBe(cfg.serverPort)
    expect(env.OBSERVE_AI_DEV_CLIENT_PORT).toBeDefined()
  })
})

describe('getServerEnv — transcript-stats env vars', () => {
  beforeEach(() => {
    delete process.env.OBSERVE_AI_TRANSCRIPT_STATS
  })
  afterEach(() => {
    delete process.env.OBSERVE_AI_TRANSCRIPT_STATS
  })

  it('omits transcript-stats env vars when feature explicitly disabled', async () => {
    process.env.OBSERVE_AI_TRANSCRIPT_STATS = '0'
    const mod = await loadModule()
    const env = mod.getServerEnv(mod.getConfig({ runtime: 'docker' }))
    expect(env.OBSERVE_AI_TRANSCRIPT_STATS).toBe('0')
    expect(env.OBSERVE_AI_TRANSCRIPT_CLAUDE_HOST_BASE).toBe('')
    expect(env.OBSERVE_AI_TRANSCRIPT_CLAUDE_CONTAINER_BASE).toBe('')
    expect(env.OBSERVE_AI_TRANSCRIPT_CODEX_HOST_BASE).toBe('')
    expect(env.OBSERVE_AI_TRANSCRIPT_CODEX_CONTAINER_BASE).toBe('')
  })

  it('enables transcript-stats by default when env var is unset', async () => {
    const mod = await loadModule()
    const env = mod.getServerEnv(mod.getConfig({ runtime: 'docker' }))
    expect(env.OBSERVE_AI_TRANSCRIPT_STATS).toBe('1')
  })

  it('populates per-class transcript-stats env vars when feature enabled in docker', async () => {
    process.env.OBSERVE_AI_TRANSCRIPT_STATS = '1'
    const mod = await loadModule()
    const env = mod.getServerEnv(mod.getConfig({ runtime: 'docker' }))
    expect(env.OBSERVE_AI_TRANSCRIPT_STATS).toBe('1')
    // Defaults: ~/.claude/projects and ~/.codex/sessions.
    expect(env.OBSERVE_AI_TRANSCRIPT_CLAUDE_HOST_BASE).toMatch(/\.claude\/projects$/)
    expect(env.OBSERVE_AI_TRANSCRIPT_CLAUDE_CONTAINER_BASE).toBe('/host/.claude/projects')
    expect(env.OBSERVE_AI_TRANSCRIPT_CODEX_HOST_BASE).toMatch(/\.codex\/sessions$/)
    expect(env.OBSERVE_AI_TRANSCRIPT_CODEX_CONTAINER_BASE).toBe('/host/.codex/sessions')
  })

  it('omits transcript-stats bases in local mode even when enabled', async () => {
    process.env.OBSERVE_AI_TRANSCRIPT_STATS = '1'
    const mod = await loadModule()
    const env = mod.getServerEnv(mod.getConfig({ runtime: 'local' }))
    expect(env.OBSERVE_AI_TRANSCRIPT_STATS).toBe('1')
    expect(env.OBSERVE_AI_TRANSCRIPT_CLAUDE_HOST_BASE).toBe('')
    expect(env.OBSERVE_AI_TRANSCRIPT_CLAUDE_CONTAINER_BASE).toBe('')
    expect(env.OBSERVE_AI_TRANSCRIPT_CODEX_HOST_BASE).toBe('')
    expect(env.OBSERVE_AI_TRANSCRIPT_CODEX_CONTAINER_BASE).toBe('')
  })

  it('user-overrides host paths via env vars', async () => {
    process.env.OBSERVE_AI_TRANSCRIPT_STATS = '1'
    process.env.OBSERVE_AI_TRANSCRIPT_CLAUDE_HOST_BASE = '/custom/claude'
    process.env.OBSERVE_AI_TRANSCRIPT_CODEX_HOST_BASE = '/custom/codex'
    try {
      const mod = await loadModule()
      const env = mod.getServerEnv(mod.getConfig({ runtime: 'docker' }))
      expect(env.OBSERVE_AI_TRANSCRIPT_CLAUDE_HOST_BASE).toBe('/custom/claude')
      expect(env.OBSERVE_AI_TRANSCRIPT_CODEX_HOST_BASE).toBe('/custom/codex')
    } finally {
      delete process.env.OBSERVE_AI_TRANSCRIPT_CLAUDE_HOST_BASE
      delete process.env.OBSERVE_AI_TRANSCRIPT_CODEX_HOST_BASE
    }
  })
})
