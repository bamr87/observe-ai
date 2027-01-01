// What a question may ask for, and the words it may use for a time.

export const COST_LABEL = 'API-equivalent (estimate)'
export const TIMEOUT_S = 10
const DAY_S = 86_400
export const MAX_WINDOW_S = 30 * DAY_S
export const MAX_SERIES = 200
/** For each series of a range query. The step is raised to fit. */
export const MAX_POINTS = 500
export const MAX_HITS = 100
export const MAX_SPANS = 50
export const MAX_QUERY_CHARS = 2000
export const MAX_TEXT_CHARS = 200

/** The caller asked for something that cannot be answered. The message says what. */
export class BadQuery extends Error {}

const UNITS: Record<string, number> = {
  ms: 0.001,
  s: 1,
  m: 60,
  h: 3600,
  d: DAY_S,
  w: 7 * DAY_S,
  y: 365 * DAY_S,
}
// Bounded, because an unbounded (\d+unit)+ can be made to run for minutes.
export const DURATION = String.raw`(?:\d{1,10}(?:ms|[smhdwy])){1,8}`
const DURATION_RX = new RegExp(`^${DURATION}$`)

/** '90s', '1h30m', '7d' or plain seconds ('300') to seconds. */
export function seconds(text: string): number {
  if (/^\d{1,15}(?:\.\d{1,9})?$/.test(text)) return Number(text)
  if (!DURATION_RX.test(text)) {
    throw new BadQuery(`not a duration: '${text}' (use 90s, 15m, 1h30m, 7d)`)
  }
  let total = 0
  for (const [, n, unit] of text.matchAll(/(\d+)(ms|[smhdwy])/g)) total += Number(n) * UNITS[unit]
  return total
}

const ISO = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?)(Z|[+-]\d\d:?\d\d)?)?$/

/** 'now', 'now-6h', '6h' (the same), unix seconds or ISO 8601 to unix seconds. */
export function timestamp(text: string, now: number): number {
  const s = text.trim()
  if (s === 'now') return now
  if (s.startsWith('now-')) return now - seconds(s.slice(4))
  if (/^\d{9,12}(?:\.\d{1,9})?$/.test(s)) return Number(s)
  if (DURATION_RX.test(s)) return now - seconds(s)
  const [, day, time = '00:00', zone = 'Z'] = ISO.exec(s) ?? []
  const at = Date.parse(`${day}T${time}${zone.replace(/^([+-]\d\d)(\d\d)$/, '$1:$2')}`)
  if (Number.isNaN(at)) {
    throw new BadQuery(`not a time: '${text}' (use now, now-6h, 6h, unix seconds or ISO 8601)`)
  }
  return at / 1000
}

export interface Window {
  start: number
  end: number
}

export function windowOf(
  since: string | undefined,
  until: string | undefined,
  ago: string,
): Window {
  const now = Date.now() / 1000
  const start = timestamp(since || ago, now)
  const end = until ? timestamp(until, now) : now
  if (end <= start) throw new BadQuery('the window is empty: its start must be before its end')
  // A second of grace: `now-30d` is exactly 30 days, but only on paper.
  if (end - start > MAX_WINDOW_S + 1) {
    throw new BadQuery(`the window is ${((end - start) / DAY_S).toFixed(1)} days; the limit is 30`)
  }
  return { start, end }
}

/** Unix seconds as 2026-11-15T10:00:00+00:00. */
export const iso = (at: number) => new Date(at * 1000).toISOString().slice(0, 19) + '+00:00'

/** A field by its dotted path, whether the store sent it nested or as one key. */
export function pick(from: unknown, dotted: string): any {
  if (from === null || typeof from !== 'object') return undefined
  if (Object.hasOwn(from, dotted)) return (from as any)[dotted]
  let at: any = from
  for (const part of dotted.split('.')) {
    if (at === null || typeof at !== 'object' || !Object.hasOwn(at, part)) return undefined
    at = at[part]
  }
  return at
}

export const round = (n: number, digits: number) => Number(n.toFixed(digits))
