import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { may } from '@/lib/tenant'
import {
  ago,
  groupAlerts,
  machinesApi,
  type AlertGroup,
  type MachineDetail,
} from '@/lib/machines-api'
import { cn } from '@/lib/utils'
import { Mark, ofSeverity } from './level'

/** This many problems before the rest is behind a button: the jobs come after them. */
const FIRST = 8

export function Alerts({ machine }: { machine: MachineDetail }) {
  const [state, setState] = useState<'open' | 'all'>('open')
  const [all, setAll] = useState(false)
  const client = useQueryClient()
  const { data } = useQuery({
    queryKey: ['machine-alerts', machine.name, state],
    queryFn: () => machinesApi.alerts(machine.name, state),
    refetchInterval: 10_000,
  })
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ['machine-alerts', machine.name] }),
      client.invalidateQueries({ queryKey: ['machines'] }),
    ])
  const acknowledge = useMutation({
    mutationFn: async (ids: number[]) => {
      for (let i = 0; i < ids.length; i += 500) {
        await machinesApi.acknowledge(machine.name, ids.slice(i, i + 500))
      }
    },
    onSuccess: refresh,
  })
  const pattern = useMutation({
    mutationFn: ({ fp, verb }: { fp: string; verb: 'mute' | 'judge' }) =>
      machinesApi.pattern(machine.name, fp, verb, verb === 'mute' ? { days: 30 } : {}),
    onSuccess: (_, { verb }) => {
      toast.success(
        verb === 'mute'
          ? `${machine.name} will stay quiet about this for 30 days`
          : `${machine.name} will judge this again`,
      )
      return refresh()
    },
  })

  const groups = groupAlerts(data?.alerts ?? [])
  const open = (data?.alerts ?? []).filter((a) => !a.acked).map((a) => a.id)
  const busy = acknowledge.isPending || pattern.isPending

  return (
    <section aria-labelledby="alerts">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h2 id="alerts" className="text-sm font-semibold">
          Alerts
        </h2>
        <span className="text-xs text-muted-foreground">
          {data &&
            (groups.length
              ? `${groups.length} ${groups.length === 1 ? 'problem' : 'problems'}, ${data.alerts.length}${data.more ? '+' : ''} alerts`
              : state === 'open'
                ? 'nothing open'
                : 'none')}
        </span>
        <div className="ml-auto flex gap-1">
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setState(state === 'open' ? 'all' : 'open')}
          >
            {state === 'open' ? 'Show acknowledged' : 'Show open only'}
          </Button>
          {may('write') && open.length > 1 && (
            <Button
              variant="outline"
              size="xs"
              disabled={busy}
              onClick={() => acknowledge.mutate(open)}
            >
              Acknowledge all {open.length}
            </Button>
          )}
        </div>
      </div>
      <ul className="divide-y rounded-lg border empty:hidden">
        {(all ? groups : groups.slice(0, FIRST)).map((g) => (
          <AlertRow
            key={g.key}
            group={g}
            canMute={machine.alertVerbs.includes('mute') && machine.online}
            busy={busy}
            onAcknowledge={() => acknowledge.mutate(g.ids)}
            onPattern={(verb) => pattern.mutate({ fp: g.latest.fp, verb })}
          />
        ))}
      </ul>
      {groups.length > FIRST && (
        <Button variant="ghost" size="xs" className="mt-1" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${groups.length} problems`}
        </Button>
      )}
    </section>
  )
}

function AlertRow({
  group: { latest, severity, ids, first },
  canMute,
  busy,
  onAcknowledge,
  onPattern,
}: {
  group: AlertGroup
  canMute: boolean
  busy: boolean
  onAcknowledge: () => void
  onPattern: (verb: 'mute' | 'judge') => void
}) {
  const [open, setOpen] = useState(false)
  const { detail } = latest
  const verdict = detail.verdict
  return (
    <li className={cn(latest.acked && 'opacity-60')}>
      <div className="flex items-start gap-2 px-3 py-2">
        <button
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-left"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <ChevronRight
            className={cn(
              'mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform',
              open && 'rotate-90',
            )}
          />
          <Mark look={ofSeverity(severity)} label={severity} className="mt-0.5" />
          <span className="min-w-0">
            <span className={cn('block text-sm', !open && 'line-clamp-2')}>{latest.title}</span>
            <span className="text-xs text-muted-foreground">
              {severity}
              {ids.length > 1
                ? `, ${ids.length} times since ${ago(first)}, last ${ago(latest.at)}`
                : `, ${ago(latest.at)}`}
              {latest.source === 'llm' && ', judged by a model'}
            </span>
          </span>
        </button>
        {may('write') && !latest.acked && (
          <Button variant="outline" size="xs" disabled={busy} onClick={onAcknowledge}>
            Acknowledge
          </Button>
        )}
      </div>
      {open && (
        <div className="space-y-2 pr-3 pb-3 pl-14 text-sm">
          {verdict?.explanation && (
            <p className="max-w-prose">
              {verdict.explanation} {verdict.action}
              <span className="text-muted-foreground"> (model’s verdict: {verdict.verdict})</span>
            </p>
          )}
          {(detail.samples?.length ? detail.samples : [detail.message]).filter(Boolean).map((s) => (
            <pre
              key={s}
              className="max-h-40 overflow-auto rounded bg-muted px-2 py-1 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"
            >
              {s}
            </pre>
          ))}
          <p className="text-xs text-muted-foreground">
            {[detail.ident, detail.unit, latest.rule && `rule ${latest.rule}`]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {may('write') && canMute && latest.fp && (
            <div className="flex gap-1">
              <Button variant="outline" size="xs" disabled={busy} onClick={() => onPattern('mute')}>
                Mute for 30 days
              </Button>
              <Button variant="ghost" size="xs" disabled={busy} onClick={() => onPattern('judge')}>
                Judge again
              </Button>
            </div>
          )}
        </div>
      )}
    </li>
  )
}
