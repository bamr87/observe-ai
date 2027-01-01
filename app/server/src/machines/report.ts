// What a machine may say about itself, and how much of it is kept.
//
// A report comes from a program on somebody else's computer. Every field is
// checked and cut to size here; what is not listed here is not stored.

import { redactText } from '../platform/redact'
import type { ContentMode } from '../platform/settings'

export class BadReport extends Error {}

export const SEVERITIES = ['info', 'warn', 'high', 'critical'] as const
export type Severity = (typeof SEVERITIES)[number]
export const JOB_VERBS = ['start', 'stop', 'restart'] as const
export type JobVerb = (typeof JOB_VERBS)[number]
export const ALERT_VERBS = ['ack', 'mute', 'unmute', 'judge'] as const
export type AlertVerb = (typeof ALERT_VERBS)[number]

const MAX_JOBS = 2000
const MAX_ROWS = 200
const MAX_ALERTS = 500
const MAX_IDS = 2000

export interface Job {
  id: string
  kind: 'service' | 'timer' | 'container'
  name: string
  description: string
  group: string
  state: string
  sub: string
  result: string
  exit: number | null
  enabled: string
  type: string
  since: number | null
  restarts: number | null
  mem: number | null
  cpu: number | null
  timer: string
  runs: string
  next: number | null
  last: number | null
  level: number
  /** What the machine's own settings let the dashboard ask for this job. */
  can: JobVerb[]
}

export interface Resource {
  kind: string
  name: string
  pct: number | null
  used: number | null
  total: number | null
  level: number
  note: string
  temp: number | null
  power: number | null
}

export interface Alert {
  id: number
  at: number
  severity: Severity
  source: string
  rule: string
  category: string
  fp: string
  key: string
  title: string
  detail: Record<string, unknown>
  acked: boolean
}

/** The part that is replaced by every report. */
export interface Snapshot {
  sentAt: number
  every: number
  errors: string[]
  facts: {
    description: string
    os: string
    kernel: string
    cpus: number | null
    uptime: number | null
    load: number[]
    temps: Record<string, number>
  }
  resources: Resource[]
  checks: { check: string; level: number; text: string }[]
  jobs: Job[]
  alertVerbs: AlertVerb[]
}

export interface Report {
  machine: string
  snapshot: Snapshot
  /** Null when the machine did not say anything about alerts. */
  alerts: Alert[] | null
  /** Ids the machine still has open, complete from `unackedFrom` on. */
  unacked: number[] | null
  unackedFrom: number
  newestAlert: number | null
  results: { id: number; ok: boolean; message: string }[]
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

/** Also a path segment in the API and a name on the page. */
export const MACHINE_RX = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/

export function parseReport(raw: unknown, mode: ContentMode): Report {
  if (!isObject(raw)) throw new BadReport('a report is an object')
  if (raw.version !== 1) throw new BadReport('only reports of version 1 are understood')
  if (typeof raw.machine !== 'string' || !MACHINE_RX.test(raw.machine)) {
    throw new BadReport('machine is 1 to 64 letters, digits, dots, hyphens and underscores')
  }

  const mask = (s: string) => (mode === 'full' ? s : redactText(s, () => {}))
  const text = (v: unknown, max: number) => (typeof v === 'string' ? mask(v.slice(0, max)) : '')
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const level = (v: unknown) => (v === 1 || v === 2 ? v : 0)
  /** Seconds on the machine's clock → milliseconds. */
  const ms = (v: unknown) => {
    const n = num(v)
    return n === null || n <= 0 || n > 1e11 ? null : Math.round(n * 1000)
  }
  const rows = (key: string, max: number): Record<string, unknown>[] => {
    const v = raw[key]
    if (v === undefined || v === null) return []
    if (!Array.isArray(v)) throw new BadReport(`${key} is a list`)
    if (v.length > max) throw new BadReport(`${key} has more than ${max} entries`)
    return v.filter(isObject)
  }
  const pick = <T extends string>(v: unknown, from: readonly T[]): T[] =>
    Array.isArray(v) ? from.filter((x) => v.includes(x)) : []

  const facts = isObject(raw.facts) ? raw.facts : {}
  const temps = isObject(facts.temps) ? facts.temps : {}

  const snapshot: Snapshot = {
    sentAt: ms(raw.sent_at) ?? Date.now(),
    every: Math.min(Math.max(num(raw.every) ?? 30, 1), 3600),
    errors: Array.isArray(raw.errors) ? raw.errors.slice(0, 10).map((e) => text(e, 300)) : [],
    facts: {
      description: text(facts.description, 300),
      os: text(facts.os, 100),
      kernel: text(facts.kernel, 100),
      cpus: num(facts.cpus),
      uptime: num(facts.uptime),
      load: Array.isArray(facts.load) ? facts.load.slice(0, 3).map((v) => num(v) ?? 0) : [],
      temps: Object.fromEntries(
        Object.entries(temps)
          .slice(0, 50)
          .flatMap(([k, v]) => (num(v) === null ? [] : [[k.slice(0, 60), num(v)!]])),
      ),
    },
    resources: rows('resources', MAX_ROWS).map((r) => ({
      kind: text(r.kind, 20),
      name: text(r.name, 120),
      pct: num(r.pct),
      used: num(r.used),
      total: num(r.total),
      level: level(r.level),
      note: text(r.note, 200),
      temp: num(r.temp),
      power: num(r.power),
    })),
    checks: rows('checks', MAX_ROWS).map((r) => ({
      check: text(r.check, 60),
      level: level(r.level),
      text: text(r.text, 500),
    })),
    jobs: rows('jobs', MAX_JOBS).flatMap((r) => {
      const kind = (['service', 'timer', 'container'] as const).find((k) => k === r.kind)
      // An id is echoed back to the machine, so it is taken as it is or not at all.
      if (typeof r.id !== 'string' || !r.id || r.id.length > 300 || !kind) return []
      return [
        {
          id: r.id,
          kind,
          name: text(r.name, 260),
          description: text(r.description, 300),
          group: text(r.group, 100),
          state: text(r.state, 30),
          sub: text(r.sub, 100),
          result: text(r.result, 60),
          exit: num(r.exit),
          enabled: text(r.enabled, 30),
          type: text(r.type, 30),
          since: ms(r.since),
          restarts: num(r.restarts),
          mem: num(r.mem),
          cpu: num(r.cpu),
          timer: text(r.timer, 260),
          runs: text(r.runs, 260),
          next: ms(r.next),
          last: ms(r.last),
          level: level(r.level),
          can: pick(r.can, JOB_VERBS),
        },
      ]
    }),
    alertVerbs: pick(raw.alert_verbs, ALERT_VERBS),
  }

  const wholeId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0
  const alerts = rows('alerts', MAX_ALERTS).flatMap((r): Alert[] => {
    const severity = SEVERITIES.find((s) => s === r.severity)
    if (!wholeId(r.id) || !severity) return []
    const d = isObject(r.detail) ? r.detail : {}
    const v = isObject(d.verdict) ? d.verdict : null
    const quiet = mode === 'metadata' // no text that came from a log line
    const rule = text(r.rule, 60)
    const ident = text(d.ident, 100)
    return [
      {
        id: r.id,
        at: ms(r.ts) ?? Date.now(),
        severity,
        source: text(r.source, 20),
        rule,
        category: text(r.category, 30),
        fp: typeof r.fp === 'string' && /^[0-9a-f]{0,64}$/.test(r.fp) ? r.fp : '',
        key: quiet ? '' : text(r.key, 300),
        title: quiet
          ? [rule || 'log pattern', ident].filter(Boolean).join(': ')
          : text(r.title, 300),
        detail: {
          ident,
          unit: text(d.unit, 200),
          count: num(d.count),
          ...(quiet
            ? {}
            : {
                message: text(d.message, 1000),
                samples: Array.isArray(d.samples)
                  ? d.samples.slice(0, 5).map((s) => text(s, 500))
                  : [],
              }),
          verdict: v && {
            verdict: text(v.verdict, 20),
            confidence: num(v.confidence),
            ...(quiet
              ? {}
              : { explanation: text(v.explanation, 1000), action: text(v.action, 500) }),
          },
        },
        acked: r.acked === true,
      },
    ]
  })

  return {
    machine: raw.machine,
    snapshot,
    alerts: Array.isArray(raw.alerts) ? alerts : null,
    unacked: Array.isArray(raw.unacked) ? raw.unacked.filter(wholeId).slice(-MAX_IDS) : null,
    unackedFrom: num(raw.unacked_from) ?? 0,
    newestAlert: num(raw.newest_alert),
    results: rows('results', MAX_ROWS).flatMap((r) =>
      wholeId(r.id) ? [{ id: r.id, ok: r.ok === true, message: text(r.message, 500) }] : [],
    ),
  }
}
