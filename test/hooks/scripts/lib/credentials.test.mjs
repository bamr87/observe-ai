import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  ensureLocalCredentials,
  ingestToken,
  operatorToken,
} from '../../../../hooks/scripts/lib/credentials.mjs'
import { callbackUrlFor, handleCallbackRequests } from '../../../../hooks/scripts/lib/callbacks.mjs'
import { containerUserArgs } from '../../../../hooks/scripts/lib/docker.mjs'

const CLI = resolve(import.meta.dirname, '../../../../hooks/scripts/observe_cli.mjs')
let dir
let config
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oai-cred-'))
  config = { dataDir: dir, apiBaseUrl: 'http://127.0.0.1:4990/api' }
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

describe('local credentials', () => {
  it('are made once, private, in the format the server checks', () => {
    const first = ensureLocalCredentials(config)
    expect(first.operatorToken).toMatch(/^oai_[a-z0-9]{12}_[A-Za-z0-9_-]{43}$/)
    expect(first.ingestToken).not.toBe(first.operatorToken)
    expect(statSync(join(dir, 'credentials.json')).mode & 0o777).toBe(0o600)
    expect(ensureLocalCredentials(config)).toEqual(first)
    expect(readdirSync(dir)).toEqual(['credentials.json'])
  })

  it('are the same for every process when several start at once', async () => {
    const script = `import('${resolve(import.meta.dirname, '../../../../hooks/scripts/lib/credentials.mjs')}').then(m => console.log(m.ensureLocalCredentials({dataDir:'${dir}'}).ingestToken))`
    const runs = await Promise.all(
      Array.from(
        { length: 8 },
        () =>
          new Promise((ok, no) =>
            execFile('node', ['-e', script], (e, out) => (e ? no(e) : ok(out.trim()))),
          ),
      ),
    )
    expect(new Set(runs).size).toBe(1)
    expect(readdirSync(dir)).toEqual(['credentials.json'])
  })

  it('go to the local server only', () => {
    const { ingestToken: local } = ensureLocalCredentials(config)
    expect(ingestToken(config)).toBe(local)
    for (const apiBaseUrl of [
      'https://observe.example/api',
      'http://127.0.0.1.evil.example/api',
      'nonsense',
    ]) {
      expect(ingestToken({ ...config, apiBaseUrl })).toBeNull()
      expect(operatorToken({ ...config, apiBaseUrl })).toBeNull()
    }
  })

  it('give way to a token from the environment or a file', () => {
    ensureLocalCredentials(config)
    writeFileSync(join(dir, 'tok'), 'from-file\n')
    vi.stubEnv('OBSERVE_AI_TOKEN_FILE', join(dir, 'tok'))
    expect(ingestToken({ ...config, apiBaseUrl: 'https://observe.example/api' })).toBe('from-file')
    vi.stubEnv('OBSERVE_AI_TOKEN', 'from-env')
    expect(ingestToken(config)).toBe('from-env')
  })
})

describe('callback addresses from the server', () => {
  const origin = 'http://127.0.0.1:4990'
  it('are used only when they are our own callback route', () => {
    expect(callbackUrlFor(origin, '/api/callbacks/session-info/s1')).toBe(
      `${origin}/api/callbacks/session-info/s1`,
    )
    for (const bad of [
      '@evil.example/api/callbacks/x',
      '//evil.example/api/callbacks/x',
      'https://evil.example/api/callbacks/x',
      '.evil.example/api/callbacks/x',
      '\\\\evil.example/api/callbacks/x',
      '/api/callbacks/../data',
      '/api/data',
      '',
      null,
    ]) {
      expect([bad, callbackUrlFor(origin, bad)]).toEqual([bad, null])
    }
  })

  it('refused ones are never contacted', async () => {
    let hits = 0
    const evil = createServer((_q, s) => (hits++, s.end('{}')))
    await new Promise((ok) => evil.listen(0, '127.0.0.1', ok))
    const log = { debug() {}, trace() {}, warn: vi.fn(), error() {} }
    const transcript = join(dir, 't.jsonl')
    writeFileSync(transcript, '{"gitBranch":"main"}\n')
    await handleCallbackRequests(
      [
        {
          name: 'getSessionInfo',
          callback: `@127.0.0.1:${evil.address().port}/api/callbacks/session-info/s`,
          args: { agentClass: 'claude-code' },
        },
      ],
      {
        config: { ...config, baseOrigin: origin, allowedCallbacks: new Set(['getSessionInfo']) },
        log,
        transcriptPath: transcript,
      },
    )
    evil.close()
    expect(hits).toBe(0)
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Refused callback address'))
  })
})

/** What app/server/src/platform/tokens.ts answers, for the token it was given. */
function proofFor(token, url) {
  const nonce = new URL(url, 'http://x').searchParams.get('nonce')
  const hash = createHash('sha256').update(token.slice(17)).digest('hex')
  return createHmac('sha256', hash).update(`observe-ai proof ${nonce}`).digest('hex')
}

describe('the hook command', () => {
  /** A server on a local port, and a hook that sends one event to it. */
  async function withServer(answer) {
    const seen = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        seen.push({ url: req.url, authorization: req.headers.authorization, body })
        const { status = 200, json } = answer(req)
        res
          .writeHead(status, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(json ?? {}))
      })
    })
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
    const run = () =>
      new Promise((ok) => {
        const child = execFile(
          'node',
          [CLI, 'hook-sync'],
          {
            env: {
              PATH: process.env.PATH,
              HOME: dir,
              OBSERVE_AI_LOCAL_DATA_ROOT: dir,
              OBSERVE_AI_API_BASE_URL: `http://127.0.0.1:${server.address().port}/api`,
            },
          },
          (_e, out) => ok(JSON.parse(out).systemMessage),
        )
        child.stdin.end(
          JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart', cwd: '/x' }),
        )
      })
    return { seen, run, close: () => server.close() }
  }
  const localPair = () => {
    mkdirSync(join(dir, 'data'))
    return ensureLocalCredentials({ dataDir: join(dir, 'data') })
  }

  it('signs events, and says so when the server refuses the token', async () => {
    const { ingestToken: token } = localPair()
    let status = 201
    const { seen, run, close } = await withServer((req) =>
      req.url.startsWith('/api/auth/proof')
        ? { json: { proof: proofFor(token, req.url) } }
        : { status, json: { id: 1 } },
    )
    expect(await run()).toContain('logging events')
    status = 401
    expect(await run()).toContain('does not accept')
    close()
    expect(seen.map((r) => r.authorization)).toEqual([
      undefined,
      `Bearer ${token}`,
      undefined,
      `Bearer ${token}`,
    ])
    expect(readFileSync(join(dir, 'logs/cli.log'), 'utf8')).not.toContain(token)
  })

  it('sends another program on the port neither the token nor the event', async () => {
    const { ingestToken: token } = localPair()
    for (const proof of [undefined, 'ab', '0'.repeat(64)]) {
      const { seen, run, close } = await withServer(() => ({ json: { ok: true, proof } }))
      expect(await run()).toContain('does not accept')
      close()
      expect(seen).toHaveLength(1)
      expect(JSON.stringify(seen)).not.toContain(token.slice(17))
      expect(seen[0].body).toBe('')
    }
  })
})

it('the container runs as the person who started it', () => {
  expect(containerUserArgs(true, { uid: 1000, gid: 1000 })).toEqual(['--user', '0:0'])
  expect(containerUserArgs(false, { uid: 501, gid: 20 })).toEqual(['--user', '501:20'])
  expect(containerUserArgs(false, { uid: undefined, gid: undefined })).toEqual([])
})
