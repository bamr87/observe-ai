// What a store's text looks like in an answer: masked, and no longer than people read.
//
// The stores hold masked text already. This is the second look, for what reached
// them another way, and for email addresses, which the stores keep.

import { mask, redactText } from '../platform/redact'

export const MAX_FIELD_CHARS = 2000
/** How far past the cut the patterns read, so that a secret on the cut is seen whole. */
const LOOKAHEAD = 4096

const DOMAIN = /@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,63}/g
const LOCAL = /[A-Za-z0-9._%+-]/

/** Finds the @ and then reads back: a long run of letters is not tried from each of them. */
function withoutEmails(text: string): string {
  let out = ''
  let done = 0
  for (const m of text.matchAll(DOMAIN)) {
    let from = m.index
    while (from > done && m.index - from < 64 && LOCAL.test(text[from - 1])) from--
    if (from === m.index) continue
    out += text.slice(done, from) + mask('email')
    done = m.index + m[0].length
  }
  return out + text.slice(done)
}

const masked = (text: string) => withoutEmails(redactText(text, () => {}))

export function cleanText(text: string): string {
  if (text.length <= MAX_FIELD_CHARS) return masked(text)
  // Where the two disagree, the cut went through something that has to be masked.
  const whole = masked(text.slice(0, MAX_FIELD_CHARS + LOOKAHEAD))
  const shown = masked(text.slice(0, MAX_FIELD_CHARS))
  let same = 0
  while (same < shown.length && shown[same] === whole[same]) same++
  return shown.slice(0, same) + (same < shown.length ? mask('secret') : '') + '…[cut]'
}

/** Every string inside a JSON value. */
export function clean<T>(value: T): T {
  if (typeof value === 'string') return cleanText(value) as T
  if (Array.isArray(value)) return value.map(clean) as T
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [cleanText(k), clean(v)])) as T
}
