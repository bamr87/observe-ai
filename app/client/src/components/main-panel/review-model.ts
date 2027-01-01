import type { Entry, Finding, Signal, Level } from '@/hooks/use-review'

export const priorities = {
  high: 'High priority',
  review: 'Needs review',
  precaution: 'Precaution',
  likely: 'Likely benign',
}
export const states = {
  open: 'Open',
  confirmed: 'Confirmed',
  reviewed: 'Reviewed',
  dismissed: 'Dismissed',
  remediated: 'Remediated',
}
export const levels = Object.keys(priorities) as Level[]
export const scopes = { provider: 'Agent', tool: 'Tool', project: 'Project' }
export type Dimension = keyof typeof scopes
export type Pin = {
  origin?: number
  dimension: Dimension
  label: string
  start: number
  end: number
}
export type Occurrence = { entry: Entry; signal: Signal }
export type Group = Finding & { hits: Occurrence[]; newest: number; oldest: number }
export const laneName = (entry: Entry, key: Dimension) => entry[key] || 'No tool'
export const filterDefaults = {
  term: '',
  provider: '',
  field: '',
  availability: '',
  state: '',
  evidence: '',
  level: '',
  sort: 'risk',
}

export function matchesPin(e: Entry, pin: Pin) {
  return e.at >= pin.start && e.at < pin.end && laneName(e, pin.dimension) === pin.label
}

export function groupEvents(
  entries: Entry[],
  findings: Finding[],
  filters: typeof filterDefaults,
  pin?: Pin,
) {
  const meta = new Map(findings.map((f) => [f.id, f]))
  const groups = new Map<string, Group>()
  const { term, provider, field, availability, state, evidence } = filters
  const q = term.trim().toLowerCase()
  for (const entry of entries) {
    if (
      (pin && !matchesPin(entry, pin)) ||
      (provider && entry.provider !== provider) ||
      (field && !entry.fields.includes(field))
    )
      continue
    if (availability === 'found' && !entry.found.length) continue
    if (
      availability === 'missing' &&
      entry.fields.length &&
      entry.fields.every((f) => entry.found.includes(f))
    )
      continue
    for (const signal of entry.signals) {
      const f = meta.get(signal.id)
      if (!f || (state && f.status !== state)) continue
      if (
        evidence === 'model'
          ? !signal.via
          : evidence === 'download'
            ? !entry.exportedAt
            : evidence && signal.storage !== evidence
      )
        continue
      if (
        q &&
        ![
          f.label,
          priorities[f.level],
          entry.id,
          entry.provider,
          entry.tool,
          entry.project,
          entry.session,
          entry.hook,
          ...entry.fields,
          ...entry.reasons,
        ]
          .join(' ')
          .toLowerCase()
          .includes(q)
      )
        continue
      const g: Group = groups.get(f.id) ?? { ...f, hits: [], newest: entry.at, oldest: entry.at }
      g.hits.push({ entry, signal })
      g.newest = Math.max(g.newest, entry.at)
      g.oldest = Math.min(g.oldest, entry.at)
      groups.set(f.id, g)
    }
  }
  for (const g of groups.values())
    g.hits.sort((a, b) => b.entry.at - a.entry.at || b.entry.id - a.entry.id)
  return [...groups.values()]
}

export function sortGroups(groups: Group[], filters: typeof filterDefaults) {
  const { sort, level } = filters
  return groups
    .filter((g) => !level || g.level === level)
    .sort((a, b) => {
      if (sort === 'old') return a.oldest - b.oldest
      if (sort === 'count') return b.hits.length - a.hits.length || b.newest - a.newest
      if (sort === 'new') return b.newest - a.newest
      if (sort === 'fields') return b.hits[0].entry.fields.length - a.hits[0].entry.fields.length
      return (
        Number(b.status === 'open') - Number(a.status === 'open') ||
        levels.indexOf(a.level) - levels.indexOf(b.level) ||
        b.hits.length - a.hits.length ||
        b.newest - a.newest
      )
    })
}
export function distinctEvents(groups: Group[]) {
  const events = new Map<number, Entry>()
  for (const g of groups) for (const h of g.hits) events.set(h.entry.id, h.entry)
  return [...events.values()]
}
