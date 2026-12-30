import { useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { formatBytes } from '@/lib/format-bytes'
import {
  ago,
  isOneShot,
  machinesApi,
  span,
  stateWord,
  verbsFor,
  type Job,
  type JobVerb,
  type MachineDetail,
} from '@/lib/machines-api'
import { may } from '@/lib/tenant'
import { Mark, ofLevel } from './level'

const KINDS = { all: 'All', service: 'Services', timer: 'Timers', container: 'Containers' }
type Kind = keyof typeof KINDS

const VERB: Record<JobVerb, string> = { start: 'Start', stop: 'Stop', restart: 'Restart' }
const label = (verb: JobVerb, job: Job) =>
  verb === 'start' && isOneShot(job) ? 'Run now' : VERB[verb]

/** When it last changed, or last and next ran. */
function when(job: Job, now: number): string {
  if (job.next) return `next in ${span(job.next - now)}`
  if (job.kind === 'container') return job.sub
  if (isOneShot(job) || job.timer) return job.last ? `ran ${ago(job.last, now)}` : 'not run yet'
  if (!job.since) return ''
  return `${job.state === 'active' ? 'for' : 'since'} ${span(now - job.since)}`
}

export function Jobs({ machine }: { machine: MachineDetail }) {
  const [kind, setKind] = useState<Kind>('all')
  const [trouble, setTrouble] = useState(false)
  const [search, setSearch] = useState('')
  const [asking, setAsking] = useState<{ job: Job; verb: JobVerb } | null>(null)
  const client = useQueryClient()
  const ask = useMutation({
    mutationFn: ({ job, verb }: { job: Job; verb: JobVerb }) =>
      machinesApi.job(machine.name, verb, job.id),
    onSettled: () => client.invalidateQueries({ queryKey: ['machine', machine.name] }),
  })

  const now = Date.now()
  const rows = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean)
    return machine.jobs
      .filter((j) => kind === 'all' || j.kind === kind)
      .filter((j) => !trouble || j.level > 0)
      .filter((j) => {
        const text = `${j.name} ${j.description} ${j.group} ${stateWord(j)}`.toLowerCase()
        return words.every((w) => text.includes(w))
      })
      .sort((a, b) => b.level - a.level || a.name.localeCompare(b.name))
  }, [machine.jobs, kind, trouble, search])
  const inTrouble = machine.jobs.filter((j) => j.level > 0).length
  const onItsWay = new Map(
    machine.requests
      .filter((r) => r.state === 'waiting' || r.state === 'sent')
      .map((r) => [r.target, r]),
  )
  const mayAct = may('manage') && machine.online
  const acts = mayAct && machine.jobs.some((j) => j.can.length)

  return (
    <section aria-labelledby="jobs">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h2 id="jobs" className="mr-2 text-sm font-semibold">
          Jobs
        </h2>
        {(Object.keys(KINDS) as Kind[]).map((k) => (
          <Button
            key={k}
            size="xs"
            variant={kind === k ? 'secondary' : 'ghost'}
            aria-pressed={kind === k}
            onClick={() => setKind(k)}
          >
            {KINDS[k]}
          </Button>
        ))}
        {(inTrouble > 0 || trouble) && (
          <Button
            size="xs"
            variant={trouble ? 'secondary' : 'ghost'}
            aria-pressed={trouble}
            onClick={() => setTrouble(!trouble)}
          >
            <Mark look="look" /> Needs a look ({inTrouble})
          </Button>
        )}
        <Input
          aria-label="Filter jobs"
          placeholder="Filter"
          className="ml-auto h-7 w-44 text-sm"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted-foreground">
            <tr className="border-b [&>th]:px-3 [&>th]:py-1.5 [&>th]:font-medium">
              <th>Name</th>
              <th>State</th>
              <th>When</th>
              <th className="text-right">CPU</th>
              <th className="text-right">Memory</th>
              <th className="text-right">Restarts</th>
              {acts && (
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((job) => (
              <tr key={job.id} className="align-top [&>td]:px-3 [&>td]:py-1.5">
                <td className="max-w-80">
                  <div className="truncate" title={job.id}>
                    {job.name}
                  </div>
                  <div className="truncate text-xs text-muted-foreground" title={job.description}>
                    {job.group ? `${job.group} · ` : ''}
                    {job.description}
                  </div>
                </td>
                <td className="whitespace-nowrap">
                  <span className="flex items-center gap-1.5">
                    <Mark look={job.level ? ofLevel(job.level) : isUp(job) ? 'fine' : 'away'} />
                    {stateWord(job)}
                  </span>
                </td>
                <td className="whitespace-nowrap text-muted-foreground">{when(job, now)}</td>
                <td className="text-right tabular-nums">
                  {job.cpu === null
                    ? ''
                    : `${job.cpu < 10 ? job.cpu.toFixed(1) : Math.round(job.cpu)}%`}
                </td>
                <td className="text-right whitespace-nowrap tabular-nums">
                  {job.mem === null ? '' : formatBytes(job.mem)}
                </td>
                <td className="text-right tabular-nums">{job.restarts || ''}</td>
                {acts && (
                  <td className="text-right whitespace-nowrap">
                    {onItsWay.has(job.id) ? (
                      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        {onItsWay.get(job.id)!.verb} asked
                      </span>
                    ) : (
                      verbsFor(job).map((verb) => (
                        <Button
                          key={verb}
                          variant="outline"
                          size="xs"
                          className="ml-1"
                          aria-label={`${label(verb, job)} ${job.name}`}
                          disabled={ask.isPending}
                          onClick={() =>
                            verb === 'start' ? ask.mutate({ job, verb }) : setAsking({ job, verb })
                          }
                        >
                          {label(verb, job)}
                        </Button>
                      ))
                    )}
                  </td>
                )}
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">
                  {machine.jobs.length ? 'No job matches.' : 'This machine reports no jobs.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {may('manage') && !machine.jobs.some((j) => j.can.length) && machine.jobs.length > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          {machine.name} lets nobody start or stop its jobs from here. Its own file decides that,
          under <code>[observe.allow]</code>.
        </p>
      )}

      <AlertDialog open={!!asking} onOpenChange={(o) => !o && setAsking(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {asking && `${VERB[asking.verb]} ${asking.job.name}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {asking &&
                (asking.verb === 'stop'
                  ? `It stops on ${machine.name} and stays stopped until somebody starts it.`
                  : `It stops on ${machine.name} and starts again. Whatever it is doing is cut off.`)}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (asking) ask.mutate(asking)
                setAsking(null)
              }}
            >
              {asking && VERB[asking.verb]}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

const isUp = (job: Job) => ['active', 'running'].includes(job.state)
