import { useCallback, useEffect, useMemo, useRef } from 'react'
import { ArrowDown, ArrowUp, Search, X, RotateCcw } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { useWindowedSessions } from '@/hooks/use-windowed-sessions'
import { useUIStore } from '@/stores/ui-store'
import { useNotificationStore } from '@/components/sidebar/notification-indicator'
import { apiFetch } from '@/lib/tenant'
import type { RecentSession } from '@/types'
import { resolveDashboardTheme } from './registry'
import { ThemeSwitcher } from './theme-switcher'
import {
  agentsOf,
  clearFilters,
  indexActivity,
  projectKey,
  projectOf,
  selectSessions,
  series,
  setSort,
  setWindow,
  sortNames,
  useExplorer,
  type Activity,
  type Sort,
} from './explorer'
import { fmtDuration } from './themes/constellation/scale'
import { HeatStrip } from './activity'
import './explorer.css'

const limit = 1000
const presets = [0.5, 1, 6, 24, 72, 168, 720, 2160].map((hours) => hours * 3600000)
const empty: RecentSession[] = []
export function DashboardHost() {
  const f = useExplorer()
  const set = useExplorer.setState
  const input = useRef<HTMLInputElement>(null)
  const theme = resolveDashboardTheme(useUIStore((s) => s.dashboardThemeId))
  const setTheme = useUIStore((s) => s.setDashboardThemeId)
  const open = useUIStore((s) => s.openSession)
  const onOpenSession = useCallback(
    (s: RecentSession) => open(s.projectId, s.projectId ? s.projectSlug : null, s.id),
    [open],
  )
  const { data: all = empty, isLoading, isError, refetch } = useWindowedSessions(f.windowMs, limit)
  const query = useQuery<Activity>({
    queryKey: ['session-activity', f.windowMs],
    staleTime: 15000,
    refetchInterval: 30000,
    retry: 1,
    queryFn: async ({ signal }) => {
      const r = await apiFetch('/insights/activity?window_s=' + Math.round(f.windowMs / 1000), {
        signal,
      })
      if (!r.ok || !r.headers.get('content-type')?.includes('json'))
        throw Error('Activity unavailable')
      return r.json()
    },
  })
  const pending = useNotificationStore((s) => s.pending)
  const dismissed = useNotificationStore((s) => s.dismissed)
  const attention = useMemo(
    () => new Set([...pending.keys()].filter((id) => !dismissed.has(id))),
    [pending, dismissed],
  )
  const activity = query.data
  const index = useMemo(() => indexActivity(activity), [activity])
  const volumes = useMemo(
    () => new Map([...index].map(([id, rows]) => [id, rows.reduce((n, r) => n + r.events, 0)])),
    [index],
  )
  const sessions = useMemo(
    () => selectSessions(all, f, attention, volumes),
    [all, f, attention, volumes],
  )
  const cells = useMemo(
    () => (activity ? series(index, sessions, 'events', activity.bins) : []),
    [activity, index, sessions],
  )
  const projects = new Map(all.map((s) => [projectKey(s), projectOf(s)]))
  const agents = [...new Set(all.flatMap(agentsOf))].sort()
  const filtered = !!(f.search || f.project || f.agent || f.status)
  const isMap = theme.id === 'heat-map'
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        e.key !== '/' ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        (e.target as HTMLElement)?.closest?.(
          'input,textarea,select,[contenteditable], [role=dialog]',
        )
      )
        return
      e.preventDefault()
      input.current?.focus()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  const Direction = f.desc ? ArrowDown : ArrowUp
  return (
    <main className="ex-host">
      <header>
        <div className="ex-title">
          <h1>Session explorer</h1>
          <span aria-live="polite">
            {sessions.length}
            {filtered ? ' of ' + all.length : ''} sessions ·{' '}
            {new Set(sessions.map(projectKey)).size} projects
          </span>
          <ThemeSwitcher activeId={theme.id} onSelect={setTheme} />
        </div>
        <div className="ex-tools">
          <label className="ex-search">
            <Search size={15} />
            <input
              ref={input}
              type="search"
              aria-label="Search sessions"
              placeholder="Search sessions, projects, agents…"
              maxLength={180}
              value={f.search}
              onChange={(e) => set({ search: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  set({ search: '' })
                  input.current?.blur()
                }
              }}
            />
            {!f.search && <kbd>/</kbd>}
          </label>
          <select
            aria-label="Activity window"
            value={f.windowMs}
            onChange={(e) => setWindow(+e.target.value)}
          >
            {[...new Set([...presets, f.windowMs])]
              .sort((a, b) => a - b)
              .map((ms) => (
                <option key={ms} value={ms}>
                  Last {fmtDuration(ms)}
                </option>
              ))}
          </select>
          <select
            aria-label="Project"
            value={f.project}
            onChange={(e) => set({ project: e.target.value })}
          >
            <option value="">All projects</option>
            {f.project && !projects.has(f.project) && (
              <option value={f.project}>Outside window</option>
            )}
            {[...projects]
              .sort((a, b) => a[1].localeCompare(b[1]))
              .map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
          </select>
          <select
            aria-label="Agent class"
            value={f.agent}
            onChange={(e) => set({ agent: e.target.value })}
          >
            <option value="">All agents</option>
            {[...new Set([...agents, ...(f.agent ? [f.agent] : [])])].map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
          <select
            aria-label="Session state"
            value={f.status}
            onChange={(e) => set({ status: e.target.value })}
          >
            <option value="">All states</option>
            <option value="active">Open</option>
            <option value="ended">Ended</option>
            <option value="attention">Needs attention</option>
          </select>
          {(!isMap || f.rank === 'sessions') && (
            <div className="flex gap-1">
              <select
                aria-label="Sort sessions"
                value={f.sort}
                onChange={(e) => setSort(e.target.value as Sort)}
              >
                {Object.entries(sortNames).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
              <button
                title={
                  f.desc ? 'Descending · switch to ascending' : 'Ascending · switch to descending'
                }
                aria-label="Reverse sort"
                onClick={() => set({ desc: !f.desc })}
              >
                <Direction size={14} />
              </button>
            </div>
          )}
          {filtered && (
            <button title="Clear filters" onClick={clearFilters}>
              <X size={14} />
              Clear
            </button>
          )}
        </div>
        {all.length === limit && (
          <p>
            Showing the most recent {limit} sessions. Narrow the time window to refine this sample.
          </p>
        )}
        {query.isError && (
          <button onClick={() => query.refetch()}>
            <RotateCcw size={12} /> Activity {activity ? 'out of date' : 'unavailable'} · Retry
          </button>
        )}
      </header>
      <div className="flex-1 overflow-hidden">
        {isLoading || isError || !sessions.length ? (
          <div className="ex-message">
            {isError ? (
              <button onClick={() => refetch()}>Could not load sessions · Retry</button>
            ) : isLoading ? (
              'Loading sessions…'
            ) : filtered ? (
              <button onClick={clearFilters}>No matches · Clear filters</button>
            ) : (
              'No sessions in this window. Choose a longer time range.'
            )}
          </div>
        ) : (
          <theme.Component
            key={
              theme.id === 'heat-map'
                ? JSON.stringify([f.windowMs, f.search, f.status, f.project, f.agent])
                : theme.id
            }
            sessions={sessions}
            isLoading={isLoading}
            onOpenSession={onOpenSession}
            explorer={{ activity, index, volumes, error: query.isError }}
          />
        )}
      </div>
      {!isMap && activity && !!sessions.length && (
        <footer className="ex-summary">
          <button
            onClick={() => {
              set({ metric: 'events' })
              setTheme('heat-map')
            }}
          >
            Window activity ↗
          </button>
          <HeatStrip cells={cells} data={activity} />
          <b>{cells.reduce((a, b) => a + b, 0).toLocaleString()} events</b>
        </footer>
      )}
    </main>
  )
}
