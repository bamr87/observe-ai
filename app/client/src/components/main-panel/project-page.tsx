import { TimeStrip } from '@/dashboard/activity'
import { useMemo, useState, useRef } from 'react'
import { Clock, CalendarDays } from 'lucide-react'
import { useSessions } from '@/hooks/use-sessions'
import { useProjects } from '@/hooks/use-projects'
import { useUIStore } from '@/stores/ui-store'
import { SessionList } from './session-list'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

export function ProjectPage() {
  const { selectedProjectId, sessionSortOrder, setSessionSortOrder } = useUIStore()
  const { data: sessions, isLoading } = useSessions(selectedProjectId)
  const { data: projects } = useProjects()
  const project = projects?.find((p) => p.id === selectedProjectId)

  const [search, setSearch] = useState('')
  const list = useRef<HTMLDivElement>(null)
  const sorted = useMemo(() => {
    if (!sessions) return []
    const terms = search.trim().toLowerCase().split(/\s+/)
    const matches = sessions.filter((s) => {
      const text = [s.slug, s.id, ...s.agentClasses, s.metadata?.cwd].join(' ').toLowerCase()
      return terms.every((term) => text.includes(term))
    })
    if (sessionSortOrder === 'activity') {
      return matches.sort((a, b) => {
        const aTime = a.lastActivity || a.startedAt
        const bTime = b.lastActivity || b.startedAt
        return bTime - aTime
      })
    }
    return matches.sort((a, b) => b.startedAt - a.startedAt)
  }, [search, sessions, sessionSortOrder])

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      <div className="px-4 py-3 border-b border-border flex items-center flex-wrap gap-4 justify-between">
        <div>
          <h1 className="text-base font-semibold">{project?.name ?? selectedProjectId}</h1>
          <p className="text-xs text-muted-foreground mt-0.5">
            {sessions?.length ?? 0} session{sessions?.length !== 1 ? 's' : ''}
          </p>
        </div>
        <input
          type="search"
          placeholder="Find a session or agent…"
          aria-label="Search this project"
          maxLength={180}
          className="border rounded text-xs px-3 py-2 flex-1 max-w-md"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground cursor-pointer"
              onClick={() =>
                setSessionSortOrder(sessionSortOrder === 'activity' ? 'created' : 'activity')
              }
            >
              {sessionSortOrder === 'activity' ? (
                <>
                  <Clock className="h-3 w-3" /> Recent
                </>
              ) : (
                <>
                  <CalendarDays className="h-3 w-3" /> Created
                </>
              )}
            </button>
          </TooltipTrigger>
          <TooltipContent side="left" className="text-xs">
            {sessionSortOrder === 'activity'
              ? 'Sorted by recent activity'
              : 'Sorted by creation date'}
          </TooltipContent>
        </Tooltip>
      </div>
      {sorted.length > 1 && (
        <div className="flex items-center gap-3 px-4 py-2 text-xs text-muted-foreground border-b">
          {sorted.length} sessions by{' '}
          {sessionSortOrder === 'activity' ? 'last activity' : 'start time'}
          <TimeStrip
            metric="Sessions"
            times={sorted.map((s) =>
              sessionSortOrder === 'activity' ? (s.lastActivity ?? s.startedAt) : s.startedAt,
            )}
            jump={(i) => {
              const el = list.current?.querySelectorAll<HTMLElement>('[data-session-result]')[i]
              el?.scrollIntoView({ block: 'center' })
              el?.focus({ preventScroll: true })
            }}
          />
        </div>
      )}
      <div ref={list} className="flex-1 overflow-y-auto">
        {!isLoading && !sorted.length && (
          <p className="p-4 text-muted-foreground text-sm">
            {search ? 'No matching sessions' : 'No sessions yet'}
          </p>
        )}
        {isLoading && (
          <div className="flex items-center justify-center h-32 text-xs text-muted-foreground">
            Loading...
          </div>
        )}
        {!isLoading && sorted.length > 0 && (
          <SessionList query={search} sessions={sorted} sortBy={sessionSortOrder} />
        )}
      </div>
    </div>
  )
}
