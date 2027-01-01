import { useRef, useEffect } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { HeatStrip, Highlight } from '../../activity'
import {
  nameOf,
  projectOf,
  agentsOf,
  series,
  useExplorer,
  dateText,
  sortNames,
} from '../../explorer'
import type { DashboardThemeProps } from '../../types'

type Props = DashboardThemeProps & {
  preview: (id: string) => void
  point: (id: string | null) => void
  hovered: string | null
}
export function RankedSessions({
  sessions,
  onOpenSession,
  explorer: { index, activity, volumes },
  preview,
  point,
  hovered,
}: Props) {
  const { search, sort, desc, project, agent, status } = useExplorer()
  const ref = useRef<HTMLDivElement>(null)
  const list = useVirtualizer({
    getScrollElement: () => ref.current,
    count: sessions.length,
    estimateSize: () => 78,
    getItemKey: (i) => sessions[i].id,
    overscan: 4,
  })
  useEffect(() => {
    list.scrollToOffset(0)
  }, [list, search, sort, desc, project, agent, status])
  const max = Math.max(...(activity?.rows.map((r) => r.events) ?? [0]))
  return (
    <section className="cst-rail" aria-label="Matching sessions">
      <header>
        <b>Sessions · {sessions.length}</b>
        <span>
          {sortNames[sort]} {desc ? '↓' : '↑'}
        </span>
      </header>
      <div className="overflow-auto flex-1" ref={ref}>
        <div style={{ height: list.getTotalSize(), position: 'relative' }}>
          {list.getVirtualItems().map((item) => {
            const s = sessions[item.index]
            const name = nameOf(s)
            const sub = projectOf(s) + ' · ' + agentsOf(s).join(', ')
            return (
              <div
                key={s.id}
                className={'cst-rank' + (hovered === s.id ? ' is-hovered' : '')}
                style={{ transform: 'translateY(' + item.start + 'px)' }}
                onMouseEnter={() => point(s.id)}
                onMouseLeave={() => point(null)}
                onFocus={() => point(s.id)}
                onBlur={() => point(null)}
              >
                <button
                  className="flex-1 min-w-0"
                  aria-label={'Preview ' + name}
                  title={
                    name +
                    ' · ' +
                    dateText(s.lastActivity) +
                    ' · ' +
                    s.eventCount +
                    ' lifetime events'
                  }
                  onClick={() => preview(s.id)}
                >
                  <b className="block truncate">
                    <Highlight text={name} query={search} />
                  </b>
                  <span className="block truncate text-muted-foreground">
                    <Highlight text={sub} query={search} />
                  </span>
                  <span className="flex items-center gap-2 mt-1 text-[11px]">
                    {activity ? (
                      <>
                        <HeatStrip
                          compact
                          scale={max}
                          data={activity}
                          cells={series(index, [s], 'events', activity.bins)}
                        />
                        {(volumes.get(s.id) ?? 0).toLocaleString()} events
                      </>
                    ) : (
                      dateText(s.lastActivity)
                    )}
                  </span>
                </button>
                <button
                  aria-label={'Open ' + name}
                  title="Open session"
                  onClick={() => onOpenSession(s)}
                >
                  <ArrowUpRight size={15} />
                </button>
              </div>
            )
          })}
        </div>
      </div>
    </section>
  )
}
