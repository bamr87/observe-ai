// Windows, points in time and the cells of an activity lane.

import { config } from '../config'

/** A question the caller has to ask differently. The route answers 422. */
export class BadQuery extends Error {
  constructor(
    message: string,
    readonly code = 'BAD_QUERY',
  ) {
    super(message)
  }
}

export const HOUR = 3_600_000
const DAY = 24 * HOUR
export const MAX_WINDOW = 30 * DAY
const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: HOUR, d: DAY }

/** `24h` as milliseconds. */
export function parseWindow(raw: string): number {
  const m = /^(\d+)([smhd])$/.exec(raw)
  if (!m) throw new BadQuery('window must look like 1h, 24h, 7d or 30d')
  const ms = Number(m[1]) * UNITS[m[2]]
  if (ms <= 0 || ms > MAX_WINDOW) throw new BadQuery('window must be at most 30 days')
  return ms
}

const ISO =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(:\d{2})?(?:[.,](\d{1,3})\d*)?(Z|[+-]\d{2}:?\d{2})?)?$/i

/**
 * Where to start reading: an event id, a Unix time in seconds or milliseconds,
 * an ISO time (UTC when it names no zone) or how long ago, such as `1h`.
 */
export function parseSince(raw: string, now: number): { time: number; id: number } {
  const text = raw.trim()
  if (!text) return { time: 0, id: 0 }
  if (/^\d+$/.test(text)) {
    const n = Number(text)
    if (n > 1e11) return { time: n, id: 0 }
    return n > 1e9 ? { time: n * 1000, id: 0 } : { time: 0, id: n }
  }
  if (/^\d+[smhd]$/.test(text)) return { time: now - parseWindow(text), id: 0 }
  const m = ISO.exec(text)
  const zone = m?.[5]?.toUpperCase().replace(/^(.\d\d)(\d\d)$/, '$1:$2') ?? 'Z'
  const time = m
    ? Date.parse(
        `${m[1]}T${m[2] ?? '00:00'}${m[3] ?? ':00'}.${(m[4] ?? '0').padEnd(3, '0')}${zone}`,
      )
    : NaN
  if (Number.isNaN(time)) {
    throw new BadQuery('since must be an event id, a Unix or ISO time, or a duration like 1h')
  }
  return { time, id: 0 }
}

const QUARTER = 900_000
const offsets = new Map<number, number>()
let clock: Intl.DateTimeFormat | undefined

/** How far the configured time zone is ahead of UTC. No zone changes within a quarter. */
function zoneOffset(ms: number): number {
  const quarter = Math.floor(ms / QUARTER)
  let offset = offsets.get(quarter)
  if (offset === undefined) {
    clock ??= new Intl.DateTimeFormat('en-US', {
      timeZone: config.timeZone,
      timeZoneName: 'longOffset',
    })
    const name = clock.formatToParts(quarter * QUARTER).find((p) => p.type === 'timeZoneName')
    const m = /([+-])(\d\d):(\d\d)/.exec(name?.value ?? '')
    offset = m ? Number(`${m[1]}1`) * (Number(m[2]) * HOUR + Number(m[3]) * 60_000) : 0
    if (offsets.size > 10_000) offsets.clear()
    offsets.set(quarter, offset)
  }
  return offset
}

/** `2026-12-29T09:30:00-07:00`, in the configured time zone. */
export function iso(ms: number | null | undefined): string | null {
  if (!ms || Math.abs(ms) > 8.6e15) return null
  const offset = zoneOffset(ms)
  const ahead = new Date(Math.abs(offset)).toISOString().slice(11, 16)
  return new Date(ms + offset).toISOString().slice(0, 19) + (offset < 0 ? '-' : '+') + ahead
}

/** The time cells that all activity lanes of one answer share. */
export interface Cells {
  start: string | null
  start_ms: number
  bucket_s: number
  buckets: number
}

const CELL_SECONDS: Record<string, number> = {
  '1h': 120,
  '24h': 1800,
  '7d': 4 * 3600,
  '30d': 86400,
}

/**
 * Cells start on the clock (a four-hour cell at midnight, 4, 8 and so on), so a
 * refresh does not move a step to another cell. The first and the last cell are
 * usually part of one.
 */
export function cellsOf(window: string, windowMs: number, now: number): Cells {
  const seconds = CELL_SECONDS[window] ?? Math.max(60, Math.floor(windowMs / 48_000))
  const size = seconds * 1000
  const zone = zoneOffset(now)
  const start = Math.floor((now - windowMs + zone) / size) * size - zone
  return {
    start: iso(start),
    start_ms: start,
    bucket_s: seconds,
    buckets: Math.ceil((now - start) / size),
  }
}
