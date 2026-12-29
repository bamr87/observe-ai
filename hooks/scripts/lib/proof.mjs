// hooks/scripts/lib/proof.mjs
// Any program can listen on a local port while the server is down, and would be
// handed this machine's token and every prompt. So before anything is sent to a
// local address, whoever listens there has to show that it knows the token.
// Elsewhere TLS says who the server is. Node.js built-ins only.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * A question that only the token's own server can answer. The token is not in it.
 * Null when `token` is not one of ours. app/server/src/platform/tokens.ts works
 * out the same answer from the hash that it stores.
 */
export function challenge(token) {
  const parts = /^oai_([a-z0-9]{12})_([A-Za-z0-9_-]{43})$/.exec(token ?? '')
  if (!parts) return null
  const nonce = randomBytes(16).toString('hex')
  const hash = createHash('sha256').update(parts[2]).digest('hex')
  const expected = createHmac('sha256', hash).update(`observe-ai proof ${nonce}`).digest()
  return {
    path: `auth/proof?id=${parts[1]}&nonce=${nonce}`,
    answeredBy(body) {
      const given = Buffer.from(String(body?.proof ?? ''), 'hex')
      return given.length === expected.length && timingSafeEqual(given, expected)
    },
  }
}

export function isLocalUrl(url) {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)
  } catch {
    return false
  }
}
