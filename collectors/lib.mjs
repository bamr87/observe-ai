// What the collectors share. Node built-ins only, like the hooks.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { challenge, isLocalUrl } from '../hooks/scripts/lib/proof.mjs'

/** A token from NAME, or from the file NAME_FILE points at. */
export function token(name) {
  const direct = process.env[name]?.trim()
  if (direct) return direct
  const file = process.env[`${name}_FILE`]?.trim()
  if (!file) throw new Error(`set ${name} or ${name}_FILE`)
  return readFileSync(file, 'utf8').trim()
}

/** Text on one line, at most `max` characters long. */
export function clip(text, max) {
  const flat = text.replace(/\s+/g, ' ').trim()
  const start = [...flat.slice(0, 2 * max + 2)] // whole characters: an emoji is two units long
  return start.length > max ? `${start.slice(0, max - 1).join('')}…` : flat
}

export function client(base = process.env.OBSERVE_AI_URL || 'http://127.0.0.1:4990') {
  // A token goes to the server it was given for and nowhere else.
  const send = (path, init, timeout) =>
    fetch(new URL(path, base), {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    })

  async function request(path, { bearer, body, method, timeout = 10_000 }) {
    if (isLocalUrl(base)) {
      const question = challenge(bearer)
      const answer = question && (await send(`/api/${question.path}`, {}, timeout))
      if (!answer?.ok || !question.answeredBy(await answer.json())) {
        throw new Error(`the program at ${base} does not know this token`)
      }
    }
    const res = await send(
      path,
      {
        method: method ?? (body ? 'POST' : 'GET'),
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
      },
      timeout,
    )
    if (!res.ok) {
      const why = await res.json().catch(() => null)
      const reason = why?.error?.message ? `: ${why.error.message}` : ''
      const text = `${path.split('?')[0]} answered ${res.status}${reason}`
      const retryAfter = Number(res.headers.get('retry-after')) || 0
      throw Object.assign(new Error(text), { status: res.status, retryAfter })
    }
    return res
  }

  async function call(path, options) {
    return (await request(path, options)).json()
  }

  /** A list that comes in pages, from first to last. */
  call.pages = async function* (path, options) {
    for (let cursor = null; ;) {
      const query = cursor ? `${path.includes('?') ? '&' : '?'}cursor=${cursor}` : ''
      const res = await request(path + query, options)
      yield await res.json()
      cursor = res.headers.get('x-next-cursor')
      if (!cursor) return
    }
  }
  return call
}

export function loadState(path, empty) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return empty
    throw err
  }
  return { ...empty, ...JSON.parse(text) }
}

export function saveState(path, state) {
  writeFileSync(`${path}.new`, JSON.stringify(state), { mode: 0o600 })
  renameSync(`${path}.new`, path)
}

/** Run `step` for ever. A failure is reported once and waits longer each time. */
export async function repeat(step, everyMs, { maxMs = 300_000, log = console.error } = {}) {
  let wait = everyMs
  let last = null
  for (;;) {
    try {
      await step()
      if (last) log('working again')
      last = null
      wait = everyMs
    } catch (err) {
      const text = err?.cause?.code
        ? `${err.message} (${err.cause.code})`
        : String(err?.message ?? err)
      if (text !== last) log(text)
      last = text
      wait = Math.min(wait * 2, maxMs)
    }
    await new Promise((resolve) => setTimeout(resolve, wait))
  }
}
