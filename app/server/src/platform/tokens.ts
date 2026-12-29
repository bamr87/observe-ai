// API token format and hashing.
//
//   oai_<id>_<secret>     id: 12 chars [a-z0-9], secret: 43 chars base64url (256 bits)
//
// The id finds the row; the secret is compared as a SHA-256 digest in constant
// time. A 256-bit random secret needs no slow hash: there is no dictionary to
// run against it.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const TOKEN_RX = /^oai_([a-z0-9]{12})_([A-Za-z0-9_-]{43})$/
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

export interface TokenParts {
  id: string
  secret: string
}

export function randomId(length = 12): string {
  // Rejection sampling: 252 is the largest multiple of 36 below 256.
  let out = ''
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte < 252 && out.length < length) out += ID_ALPHABET[byte % 36]
    }
  }
  return out
}

export function generateToken(): TokenParts & { token: string } {
  const id = randomId()
  const secret = randomBytes(32).toString('base64url')
  return { id, secret, token: `oai_${id}_${secret}` }
}

export function parseToken(raw: string | null | undefined): TokenParts | null {
  const m = TOKEN_RX.exec((raw ?? '').trim())
  return m ? { id: m[1], secret: m[2] } : null
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

/** hooks/scripts/lib/proof.mjs works out the same value from the secret. */
export function proofOf(secretHash: string, nonce: string): string {
  return createHmac('sha256', secretHash).update(`observe-ai proof ${nonce}`).digest('hex')
}

export function secretMatches(secret: string, storedHash: string): boolean {
  const a = Buffer.from(hashSecret(secret), 'hex')
  const b = Buffer.from(storedHash, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}
