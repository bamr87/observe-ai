import { create } from 'zustand'
import { tenantStorage } from '@/lib/tenant'
import type { RecentSession } from '@/types'
import { DEFAULT_WINDOW_MS, WINDOW_MIN_MS, WINDOW_MAX_MS } from './themes/constellation/scale'

export const sortNames = {
  activity: 'Last active',
  created: 'Started',
  events: 'Total events',
  agents: 'Agents',
  name: 'Session',
  project: 'Project',
  volume: 'Window events',
}
export type Sort = keyof typeof sortNames
export const metrics = {
  events: 'Events',
  tools: 'Tool starts',
  failures: 'Tool failures',
  prompts: 'Prompts',
}
export type Metric = keyof typeof metrics
export type Counts = Record<Metric, number>
export type Activity = {
  start: number
  step: number
  bins: number
  limit: number
  rows: (Counts & { sessionId: string; bucket: number })[]
}
export const nameOf = (s: RecentSession) => s.slug || s.id.slice(0, 8)
export const projectOf = (s: RecentSession) => s.projectName || s.projectSlug || 'Unassigned'
export const projectKey = (s: RecentSession) =>
  s.projectId == null ? 'unassigned' : 'p' + s.projectId
export const agentsOf = (s: RecentSession) => (s.agentClasses.length ? s.agentClasses : ['Unknown'])
export const dateText = (ts: number) =>
  new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
const timeFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})
export const period = (data: Pick<Activity, 'start' | 'step'>, i: number) => {
  const format = timeFormatter.format
  return format(data.start + i * data.step) + ' – ' + format(data.start + (i + 1) * data.step)
}
export function indexActivity(data?: Activity) {
  const index = new Map<string, Counts[]>()
  for (const row of data?.rows ?? []) {
    const cells = index.get(row.sessionId) ?? []
    cells[row.bucket] = row
    index.set(row.sessionId, cells)
  }
  return index
}
export function series(
  index: ReturnType<typeof indexActivity>,
  sessions: RecentSession[],
  metric: Metric,
  bins: number,
) {
  const cells: number[] = Array(bins).fill(0)
  for (const s of sessions) index.get(s.id)?.forEach((r, i) => (cells[i] += r[metric]))
  return cells
}
const key = 'observe-ai-constellation-window'
const saved = Number(tenantStorage.getItem(key))
const filters = { search: '', agent: '', project: '', status: '' }
// In memory only, so Back preserves a search without saving it to storage or URLs.
export const useExplorer = create(() => ({
  ...filters,
  windowMs: saved >= WINDOW_MIN_MS && saved <= WINDOW_MAX_MS ? saved : DEFAULT_WINDOW_MS,
  sort: 'activity' as Sort,
  desc: true,
  metric: 'events' as Metric,
  group: 'project' as 'project' | 'session' | 'provider',
  rank: 'volume' as 'volume' | 'name' | 'sessions',
  color: 'volume' as 'volume' | 'recent',
  rail: true,
  labels: false,
}))
export function setWindow(ms: number) {
  const value = Math.round(ms / 1000) * 1000
  tenantStorage.setItem(key, String(value))
  useExplorer.setState({ windowMs: value })
}
export const clearFilters = () => useExplorer.setState(filters)
export function setSort(sort: Sort) {
  useExplorer.setState((s) => ({
    sort,
    desc: s.sort === sort ? !s.desc : sort !== 'name' && sort !== 'project',
  }))
}
export function matches(s: RecentSession, query: string) {
  const text = [s.id, nameOf(s), projectOf(s), s.projectSlug, ...agentsOf(s), s.metadata?.cwd]
    .join(' ')
    .toLowerCase()
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .every((term) => text.includes(term))
}
export function selectSessions(
  sessions: RecentSession[],
  f: ReturnType<typeof useExplorer.getState>,
  attention: Set<string>,
  volumes: Map<string, number>,
) {
  const value = (s: RecentSession) =>
    ({
      activity: s.lastActivity,
      created: s.startedAt,
      events: s.eventCount ?? 0,
      agents: s.agentCount ?? 0,
      name: nameOf(s),
      project: projectOf(s),
      volume: volumes.get(s.id) ?? 0,
    })[f.sort]
  return sessions
    .filter(
      (s) =>
        (!f.project || projectKey(s) === f.project) &&
        (!f.agent || agentsOf(s).includes(f.agent)) &&
        (!f.status || (f.status === 'attention' ? attention.has(s.id) : s.status === f.status)) &&
        (!f.search || matches(s, f.search)),
    )
    .sort((a, b) => {
      const x = value(a),
        y = value(b)
      return (
        (f.desc ? -1 : 1) * (typeof x === 'number' ? x - Number(y) : x.localeCompare(String(y))) ||
        a.id.localeCompare(b.id)
      )
    })
}
