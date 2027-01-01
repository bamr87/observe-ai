import { createHash, createHmac } from 'node:crypto'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ask, count, digestSession } from '../../collectors/digest.mjs'
import { collect } from '../../collectors/grok-bot.mjs'
import { client, clip, repeat } from '../../collectors/lib.mjs'

const event = (id, hookName, payload = {}) => ({ id, hookName, timestamp: 1000 + id, payload })
const write = (id, path) =>
  event(id, 'PostToolUse', { tool_name: 'Write', tool_input: { file_path: path } })

describe('digest', () => {
  const setup = (events) => {
    const posted = []
    const call = async (_path, { bearer, body }) => {
      expect(bearer).toBe('write')
      posted.push(body)
    }
    call.pages = async function* (_path, { bearer }) {
      expect(bearer).toBe('read')
      for (let i = 0; i < events.length; i += 30) yield events.slice(i, i + 30)
    }
    const batches = []
    const summarize = async (_summary, batch) => {
      batches.push(batch.length)
      return `summary ${batches.length}`
    }
    const tokens = { read: 'read', write: 'write' }
    return { posted, batches, args: { call, summarize, tokens, model: 'm' } }
  }

  it('covers a long session from its first event and files one digest', async () => {
    const { posted, batches, args } = setup(
      Array.from({ length: 90 }, (_, i) => write(i + 1, `/f${i % 3}`)),
    )
    const seen = {}
    expect(await digestSession({ session: { id: 's' }, seen, ...args })).toBe(true)
    expect(batches).toEqual([25, 25, 25, 15])
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ hookName: 'SessionDigest', sessionId: 's', timestamp: 1090 })
    expect(posted[0].payload).toMatchObject({
      message: 'summary 4',
      tools: 90,
      files_written: ['/f0', '/f1', '/f2'],
    })
    expect(await digestSession({ session: { id: 's' }, seen, ...args })).toBe(false)
  })

  it('waits for a few events, but not in a session that has ended', async () => {
    const { posted, args } = setup([write(1, '/a')])
    expect(await digestSession({ session: { id: 's' }, seen: {}, ...args })).toBe(false)
    expect(await digestSession({ session: { id: 's', stoppedAt: 1 }, seen: {}, ...args })).toBe(
      true,
    )
    expect(posted).toHaveLength(1)
  })

  it('does not summarize its own events', async () => {
    const own = Array.from({ length: 9 }, (_, i) => event(i + 1, 'SessionDigest', { message: 'x' }))
    expect(await digestSession({ session: { id: 's' }, seen: {}, ...setup(own).args })).toBe(false)
  })

  it('keeps its place when the model goes away, and picks up there', async () => {
    const events = Array.from({ length: 40 }, (_, i) => write(i + 1, '/a'))
    const { posted, args } = setup(events)
    const seen = {}
    let calls = 0
    const failing = async () => {
      if (++calls === 2) throw new Error('model is away')
      return 'first'
    }
    const run = { session: { id: 's' }, seen, ...args }
    await expect(digestSession({ ...run, summarize: failing })).rejects.toThrow('model is away')
    expect(seen.id).toBe(25)
    expect(posted).toHaveLength(0)
    expect(await digestSession(run)).toBe(true)
    expect(posted[0].payload.tools).toBe(40)
  })

  it('counts failures and only files that were written', () => {
    const read = event(2, 'PostToolUse', { tool_name: 'Read', tool_input: { file_path: '/r' } })
    const totals = count(undefined, [write(1, '/w'), read, event(3, 'PostToolUseFailure')])
    expect(totals).toEqual({ tools: 2, failures: 1, files: ['/w'] })
  })

  it('refuses an answer without a summary', async () => {
    const answer = (response) => async () => ({ ok: true, json: async () => ({ response }) })
    const args = { url: 'http://m', model: 'm', events: [write(1, '/a')] }
    expect(await ask({ ...args, fetcher: answer('{"summary":" ok "}') })).toBe('ok')
    await expect(ask({ ...args, fetcher: answer('{}') })).rejects.toThrow('no summary')
    await expect(
      ask({ ...args, fetcher: async () => ({ ok: false, status: 404 }) }),
    ).rejects.toThrow('404')
  })
})

describe('grok-bot', () => {
  let dir
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'grok-'))))
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const log = () => join(dir, 'local-exec-daemon.log')
  const finish = (items) => (
    items.forEach((i) => i.done()),
    items.filter((i) => i.event).map((i) => i.event)
  )

  it('sends each approval and each connection change once', () => {
    const approvals = [{ id: 'a1', action: 'shell', target: 'ls', recordedAtMs: 5 }, { bad: 1 }]
    writeFileSync(join(dir, 'local-tool-approvals.json'), JSON.stringify({ approvals }))
    writeFileSync(log(), 'x connected after 3s\nnoise\n')
    const state = { posted: [], offset: 0 }
    const [tool, note, ...rest] = finish(collect(dir, state))
    expect(tool).toMatchObject({
      hookName: 'PostToolUse',
      timestamp: 5,
      payload: { tool_name: 'shell', tool_input: { target: 'ls' } },
    })
    expect(note.payload.message).toBe('local-exec connected')
    expect(rest).toEqual([])
    expect(finish(collect(dir, state))).toEqual([])
  })

  it('leaves a half-written line for later and starts over when the log is replaced', () => {
    writeFileSync(log(), 'a ended err')
    const state = { posted: [], offset: 0 }
    expect(finish(collect(dir, state))).toEqual([])
    appendFileSync(log(), 'or 1\n')
    expect(finish(collect(dir, state))).toHaveLength(1)
    writeFileSync(log(), 'b connected after 1\n'.slice(0, 20))
    state.offset = 10_000
    expect(finish(collect(dir, state))).toHaveLength(1)
  })

  it('does not mark what was not sent', () => {
    writeFileSync(
      join(dir, 'local-tool-approvals.json'),
      JSON.stringify({ approvals: [{ id: 'a', action: 'x' }] }),
    )
    const state = { posted: [], offset: 0 }
    collect(dir, state)
    expect(collect(dir, state)).toHaveLength(1)
  })
})

describe('shared', () => {
  const token = `oai_${'a'.repeat(12)}_${'S'.repeat(43)}`
  const hash = createHash('sha256').update('S'.repeat(43)).digest('hex')
  /** A local server that knows the token, unless told otherwise. */
  async function serve(handler, knows = hash) {
    const seen = []
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://x')
      if (url.pathname === '/api/auth/proof') {
        const text = `observe-ai proof ${url.searchParams.get('nonce')}`
        return res.end(
          JSON.stringify({ proof: createHmac('sha256', knows).update(text).digest('hex') }),
        )
      }
      seen.push(req.url)
      handler(req, res)
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    return { seen, server, call: client(`http://127.0.0.1:${server.address().port}`) }
  }

  it('never follows a redirect with a token', async () => {
    const { server, seen, call } = await serve((_req, res) =>
      res.writeHead(302, { location: 'http://example.invalid/' }).end(),
    )
    await expect(call('/x', { bearer: token })).rejects.toThrow()
    expect(seen).toEqual(['/x'])
    server.close()
  })

  it('sends nothing to a local program that does not know the token', async () => {
    const { server, seen, call } = await serve((_req, res) => res.end('{}'), 'another')
    await expect(call('/x', { bearer: token })).rejects.toThrow('does not know this token')
    expect(seen).toEqual([])
    server.close()
  })

  it('cuts a text to one line of whole characters', () => {
    expect(clip(' a\n b ', 3)).toBe('a b')
    expect(clip('abcd', 3)).toBe('ab…')
    expect(clip('😀😀😀', 3)).toBe('😀😀😀')
    expect(clip('😀'.repeat(50), 3)).toBe('😀😀…')
  })

  it('reads a list to its last page', async () => {
    const { server, seen, call } = await serve((req, res) => {
      const more = !req.url.includes('cursor=')
      res.writeHead(200, more ? { 'x-next-cursor': '5_1' } : {}).end(more ? '[1,2]' : '[3]')
    })
    const got = []
    for await (const page of call.pages('/list?since=0', { bearer: token })) got.push(...page)
    expect(got).toEqual([1, 2, 3])
    expect(seen).toEqual(['/list?since=0', '/list?since=0&cursor=5_1'])
    server.close()
  })

  it('reports a lasting failure once', async () => {
    const lines = []
    let n = 0
    const step = async () => {
      if (++n < 4) throw new Error('down')
      if (n === 5) await new Promise(() => {})
    }
    repeat(step, 1, { log: (l) => lines.push(l) })
    await expect.poll(() => lines).toEqual(['down', 'working again'])
  })
})
