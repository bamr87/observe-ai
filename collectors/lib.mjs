// What the collectors share. Node built-ins only, like the hooks.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'

/** A token from NAME, or from the file NAME_FILE points at. */
export function token(name) {
  const direct = process.env[name]?.trim()
  if (direct) return direct
  const file = process.env[`${name}_FILE`]?.trim()
  if (!file) throw new Error(`set ${name} or ${name}_FILE`)
  return readFileSync(file, 'utf8').trim()
}

export function client(base = process.env.OBSERVE_AI_URL || 'http://127.0.0.1:4990') {
  return async function call(path, { bearer, body, timeout = 10_000 }) {
    const res = await fetch(new URL(path, base), {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
      // A token goes to the server it was given for and nowhere else.
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    })
    if (!res.ok) throw new Error(`${path.split('?')[0]} answered ${res.status}`)
    return res.json()
  }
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
