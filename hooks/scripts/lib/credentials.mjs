// hooks/scripts/lib/credentials.mjs
// Which token the hooks send, and the pair a single-user install makes for
// itself. Node.js built-ins only.

import { randomBytes } from 'node:crypto'
import { linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const CREDENTIALS_FILE = 'credentials.json'

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

/** Same format as app/server/src/platform/tokens.ts, which checks it. */
export function generateToken() {
  let id = ''
  while (id.length < 12) {
    for (const byte of randomBytes(24)) {
      if (byte < 252 && id.length < 12) id += ID_ALPHABET[byte % 36]
    }
  }
  return `oai_${id}_${randomBytes(32).toString('base64url')}`
}

/** True when the server is on this machine, where the local pair belongs. */
export function isLocalUrl(url) {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)
  } catch {
    return false
  }
}

function readCredentials(config) {
  try {
    return JSON.parse(readFileSync(resolve(config.dataDir, CREDENTIALS_FILE), 'utf8'))
  } catch {
    return null
  }
}

/**
 * Create the install's tokens on first start. The server finds this file in its
 * own data directory and adopts them, so nothing has to be typed and nothing
 * shows up in `docker inspect` or a process list.
 */
export function ensureLocalCredentials(config) {
  const existing = readCredentials(config)
  if (existing) return existing
  const file = resolve(config.dataDir, CREDENTIALS_FILE)
  const made = { tenant: 'default', operatorToken: generateToken(), ingestToken: generateToken() }
  // Written aside and linked into place: two sessions starting at once must end
  // up with one complete file, whichever of them wins.
  const draft = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`
  writeFileSync(draft, JSON.stringify(made, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  try {
    linkSync(draft, file)
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
  } finally {
    unlinkSync(draft)
  }
  return readCredentials(config)
}

/** The token for sending events, or null when none is configured. */
export function ingestToken(config) {
  const explicit = process.env.OBSERVE_AI_TOKEN?.trim()
  if (explicit) return explicit
  const file = process.env.OBSERVE_AI_TOKEN_FILE?.trim()
  if (file) return readFileSync(file, 'utf8').trim()
  // The local pair is for the local server. It is never sent anywhere else.
  return isLocalUrl(config.apiBaseUrl) ? (readCredentials(config)?.ingestToken ?? null) : null
}

/** The local operator token, used to open the dashboard and nothing else. */
export function operatorToken(config) {
  return isLocalUrl(config.apiBaseUrl) ? (readCredentials(config)?.operatorToken ?? null) : null
}
