import { List, ArrowDown, ArrowUp } from 'lucide-react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useRef, useEffect } from 'react'
import { HeatStrip, Highlight } from '../../activity'
import {
  agentsOf,
  dateText,
  nameOf,
  projectOf,
  series,
  setSort,
  sortNames,
  useExplorer,
  type Sort,
} from '../../explorer'
import type { DashboardTheme, DashboardThemeProps } from '../../types'
import {
  dismissNotification,
  NotificationIndicator,
  useSessionHasNotification,
} from '@/components/sidebar/notification-indicator'

function Status({ id, status }: { id: string; status: string }) {
  const needs = useSessionHasNotification(id)
  return needs ? (
    <NotificationIndicator
      compact
      onClick={(e) => {
        e.stopPropagation()
        dismissNotification(id)
      }}
    />
  ) : (
    <span title={status === 'active' ? 'Open' : 'Ended'} className={'ex-dot ' + status} />
  )
}

function SessionsListView({
  sessions,
  onOpenSession,
  explorer: { activity, index, volumes },
}: DashboardThemeProps) {
  const { sort, desc, search, agent, project, status } = useExplorer()
  const scroll = useRef<HTMLDivElement>(null)
  const list = useVirtualizer({
    getScrollElement: () => scroll.current,
    count: sessions.length,
    estimateSize: () => 60,
    getItemKey: (i) => sessions[i].id,
    overscan: 5,
  })
  useEffect(() => {
    list.scrollToOffset(0)
  }, [list, sort, desc, search, agent, project, status])
  const Arrow = desc ? ArrowDown : ArrowUp
  const max = Math.max(...(activity?.rows.map((r) => r.events) ?? [0]))
  const column = (id: Sort) => (
    <button
      onClick={() => {
        setSort(id)
        list.scrollToOffset(0)
      }}
      aria-pressed={sort === id}
    >
      {sortNames[id]} {sort === id && <Arrow size={12} />}
    </button>
  )
  return (
    <div className="ex-table" ref={scroll}>
      <div className="ex-list-row ex-header">
        {column('name')}
        {column('project')}
        {column('volume')}
        {column('events')}
        {column('agents')}
        {column(sort === 'created' ? 'created' : 'activity')}
      </div>
      <div style={{ height: list.getTotalSize(), position: 'relative', minWidth: 780 }}>
        {list.getVirtualItems().map((item) => {
          const s = sessions[item.index]
          const label = nameOf(s)
          const at = sort === 'created' ? s.startedAt : s.lastActivity
          return (
            <div
              className="ex-list-row ex-session"
              key={s.id}
              style={{ transform: 'translateY(' + item.start + 'px)' }}
              onClick={() => onOpenSession(s)}
            >
              <div className="flex items-center gap-2 min-w-0">
                <Status id={s.id} status={s.status} />
                <button
                  onClick={(e) => {
                    e.stopPropagation()
                    onOpenSession(s)
                  }}
                  className="min-w-0 text-left"
                  title={s.id}
                >
                  <b className="block truncate">
                    <Highlight text={label} query={search} />
                  </b>
                  <span className="block truncate text-muted-foreground">
                    <Highlight text={agentsOf(s).join(', ') + ' · ' + s.id} query={search} />
                  </span>
                </button>
              </div>
              <span className="truncate" title={projectOf(s)}>
                <Highlight text={projectOf(s)} query={search} />
              </span>
              <div className="flex items-center gap-2">
                {activity ? (
                  <>
                    <HeatStrip
                      compact
                      data={activity}
                      scale={max}
                      cells={series(index, [s], 'events', activity.bins)}
                    />
                    <span>{(volumes.get(s.id) ?? 0).toLocaleString()}</span>
                  </>
                ) : (
                  '—'
                )}
              </div>
              <span>{s.eventCount?.toLocaleString() ?? '—'}</span>
              <span>{s.agentCount ?? '—'}</span>
              <span title={new Date(at).toLocaleString()}>{dateText(at)}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
export const sessionsListTheme: DashboardTheme = {
  id: 'sessions-list',
  name: 'List',
  description: 'Sort sessions and compare lifetime and window counts',
  icon: List,
  Component: SessionsListView,
}
