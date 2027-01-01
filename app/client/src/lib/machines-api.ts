// Machines: what they report, and what may be asked of them.

import { fetchJson } from '@/lib/api-client'

export type Severity = 'info' | 'warn' | 'high' | 'critical'
export type JobVerb = 'start' | 'stop' | 'restart'
/** 0 fine, 1 needs a look, 2 needs someone now. */
export type Level = 0 | 1 | 2

export interface Resource {
  kind: string
  name: string
  pct: number | null
  used: number | null
  total: number | null
  level: Level
  note: string
  temp: number | null
  power: number | null
}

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
  type: string
  since: number | null
  restarts: number | null
  mem: number | null
  cpu: number | null
  timer: string
  next: number | null
  last: number | null
  level: Level
  can: JobVerb[]
}

export interface MachineSummary {
  name: string
  online: boolean
  lastSeen: number
  level: Level
  errors: string[]
  facts: {
    description: string
    os: string
    kernel: string
    cpus: number | null
    uptime: number | null
    load: number[]
  }
  openAlerts: Record<Severity, number>
  resources: Resource[]
}

export interface MachineRequest {
  id: number
  verb: string
  target: string
  by: string
  askedAt: number
  state: 'waiting' | 'sent' | 'done' | 'failed' | 'expired' | 'unanswered'
  doneAt: number | null
  message: string
}

export interface MachineDetail extends MachineSummary {
  checks: { check: string; level: Level; text: string }[]
  jobs: Job[]
  alertVerbs: string[]
  requests: MachineRequest[]
}

export interface MachineAlert {
  id: number
  at: number
  severity: Severity
  source: string
  rule: string
  category: string
  fp: string
  key: string
  title: string
  acked: boolean
  detail: {
    ident?: string
    unit?: string
    message?: string
    samples?: string[]
    verdict?: {
      verdict: string
      confidence: number | null
      explanation?: string
      action?: string
    } | null
  }
}

const at = (machine: string, rest = '') => `/machines/${encodeURIComponent(machine)}${rest}`
const post = <T>(path: string, body: unknown = {}) =>
  fetchJson<T>(path, { method: 'POST', body: JSON.stringify(body) })

export const machinesApi = {
  list: async () => (await fetchJson<{ machines: MachineSummary[] }>('/machines')).machines,
  get: (machine: string) => fetchJson<MachineDetail>(at(machine)),
  alerts: (machine: string, state: 'open' | 'all') =>
    fetchJson<{ alerts: MachineAlert[]; more: boolean }>(
      at(machine, `/alerts?state=${state}&limit=300`),
    ),
  job: (machine: string, verb: JobVerb, job: string) =>
    post<{ request: MachineRequest }>(at(machine, `/jobs/${verb}`), { job }),
  acknowledge: (machine: string, ids: number[]) =>
    post<{ acknowledged: number }>(at(machine, '/alerts/ack'), { ids }),
  pattern: (machine: string, fp: string, verb: 'mute' | 'unmute' | 'judge', body = {}) =>
    post(at(machine, `/patterns/${fp}/${verb}`), body),
  forget: (machine: string) => fetchJson(at(machine), { method: 'DELETE' }),
}

// --- alerts, grouped -----------------------------------------------------------

export interface AlertGroup {
  key: string
  severity: Severity
  latest: MachineAlert
  first: number
  ids: number[]
}

const RANK: Record<Severity, number> = { info: 0, warn: 1, high: 2, critical: 3 }

/** The same trouble again is one row with a count, worst first, then newest. */
export function groupAlerts(alerts: MachineAlert[]): AlertGroup[] {
  const groups = new Map<string, AlertGroup>()
  for (const a of [...alerts].sort((x, y) => y.at - x.at || y.id - x.id)) {
    const key = a.rule ? `${a.rule}|${a.key}` : a.fp || a.title
    const g = groups.get(key)
    if (!g) {
      groups.set(key, { key, severity: a.severity, latest: a, first: a.at, ids: [a.id] })
    } else {
      g.ids.push(a.id)
      g.first = a.at
      if (RANK[a.severity] > RANK[g.severity]) g.severity = a.severity
    }
  }
  return [...groups.values()].sort(
    (x, y) => RANK[y.severity] - RANK[x.severity] || y.latest.at - x.latest.at,
  )
}

// --- words for times and states ------------------------------------------------

export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.floor(s / 60)} min`
  if (s < 86_400) {
    const m = Math.floor((s % 3600) / 60)
    return `${Math.floor(s / 3600)} h${m && s < 36_000 ? ` ${m} min` : ''}`
  }
  return `${Math.floor(s / 86_400)} d`
}

export const ago = (ms: number, now = Date.now()) =>
  now - ms < 5000 ? 'just now' : `${span(now - ms)} ago`

/** A job that runs and ends: it is started, not kept running. */
export const isOneShot = (job: Job) => job.kind === 'service' && job.type === 'oneshot'

export function stateWord(job: Job): string {
  const failed = job.exit ? `failed (exit ${job.exit})` : 'failed'
  if (job.kind === 'container') {
    if (job.sub.includes('unhealthy')) return 'unhealthy'
    // The machine rates a crash 2, and a container somebody stopped 0.
    return job.state === 'exited' ? (job.level ? failed : 'stopped') : job.state
  }
  if (job.state === 'failed') return failed
  if (job.kind === 'timer') return job.state === 'active' ? 'scheduled' : 'off'
  if (job.state === 'active') return job.sub === 'exited' ? 'done' : 'running'
  if (job.state === 'activating') return 'starting'
  if (job.state === 'inactive') return isOneShot(job) || job.timer ? 'idle' : 'stopped'
  return job.state
}

/** What makes sense to ask for now, of what the machine allows. */
export function verbsFor(job: Job): JobVerb[] {
  const up = ['active', 'running', 'activating'].includes(job.state)
  return job.can.filter((v) => (v === 'start' ? !up : v === 'stop' ? up : up && !isOneShot(job)))
}
