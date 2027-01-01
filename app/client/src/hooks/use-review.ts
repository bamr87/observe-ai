import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { apiFetch } from '@/lib/tenant'
import type { ParsedEvent } from '@/types'

export type Match = {
  at: number
  fields: string[]
  reasons: string[]
  values: Record<string, unknown>
  ranges?: Record<string, [number, number][]>
}
export type Level = 'high' | 'review' | 'precaution' | 'likely'
export type Disposition = 'open' | 'reviewed' | 'confirmed' | 'dismissed' | 'remediated'
export type Finding = {
  id: string
  count: number
  label: string
  level: Level
  kind: 'value' | 'call' | 'event' | 'rule'
  status: Disposition
  lastId: number
  reopened: boolean
}
export type Signal = { id: string; storage: 'present' | 'absent' | 'unknown'; via: string | null }
export type Entry = Omit<Match, 'values'> & {
  id: number
  session: string
  provider: string
  hook: string
  found: string[]
  signals: Signal[]
  project: string
  tool: string
  exportedAt: number | null
}
type Review = {
  total?: number
  revision?: number
  urgent?: number
  groupCount?: number
  findings?: Finding[]
  matched?: number
  version?: number
  expires?: number
  entries?: Entry[]
  matches?: Record<number, Match>
}

export async function review(path = '', method = 'GET', data?: object): Promise<Review> {
  const res = await apiFetch('/review' + path, {
    method,
    body: data ? JSON.stringify(data) : undefined,
    cache: 'no-store',
    headers: { 'X-Observe-Review': 'local' },
  })
  if (!res.ok) throw Error('Local review unavailable')
  return await res.json()
}

export function useReview(path = '', enabled = true, version?: number) {
  const query = useQuery({
    queryKey: ['local-review', path, version],
    queryFn: () => review(path),
    placeholderData: path === '?list=1' ? (previous) => previous : undefined,
    enabled,
    retry: false,
    gcTime: 0,
    refetchInterval: !path ? (q) => (q.state.data?.expires ? 5000 : false) : false,
    refetchIntervalInBackground: true,
  })
  return enabled && !query.isError && (query.data?.expires ?? 0) > Date.now()
    ? query.data
    : undefined
}

export function showOriginal(e: ParsedEvent, match?: Match): ParsedEvent {
  if (!match || match.at !== e.timestamp) return e
  const { masked_fields: _, ...rest } = e.payload
  const missing = match.fields.filter((f) => !(f in match.values))
  return {
    ...e,
    payload: {
      ...rest,
      ...match.values,
      flagged_fields: match.fields,
      flag_reasons: match.reasons,
      unavailable_fields: missing,
    },
  }
}

export function useReviewEvents(session: string | null, events?: ParsedEvent[]) {
  const status = useReview()
  const data = useReview(
    '?session=' + encodeURIComponent(session ?? ''),
    !!session && !!status,
    status?.version,
  )
  return useMemo(
    () => (data?.matches ? events?.map((e) => showOriginal(e, data.matches?.[e.id])) : events),
    [events, data?.matches],
  )
}
