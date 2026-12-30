import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, Server } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  ago,
  machinesApi,
  span,
  type MachineDetail,
  type MachineRequest,
  type MachineSummary,
} from '@/lib/machines-api'
import { may } from '@/lib/tenant'
import { useUIStore } from '@/stores/ui-store'
import { Alerts } from './alerts'
import { Jobs } from './jobs'
import { Mark, ofLevel } from './level'
import { Resources } from './resources'

export const useMachines = () =>
  useQuery({ queryKey: ['machines'], queryFn: machinesApi.list, refetchInterval: 15_000 })

const LEVEL = ['Fine', 'Needs a look', 'Needs someone now']
const look = (m: MachineSummary) => (m.online ? ofLevel(m.level) : 'away')
const word = (m: MachineSummary) => (m.online ? LEVEL[m.level] : `Last heard ${ago(m.lastSeen)}`)

/** Every machine that reports to this tenant, or one of them. */
export function MachinesPage({ name }: { name: string }) {
  return (
    <main className="relative flex-1 overflow-y-auto">
      <div className="mx-auto max-w-6xl p-6">{name ? <Machine name={name} /> : <List />}</div>
    </main>
  )
}

function List() {
  const { data } = useMachines()
  const open = useUIStore((s) => s.openMachines)
  if (!data) return null
  if (!data.length) return <HowTo />
  return (
    <>
      <h1 className="mb-4 text-lg font-semibold">Machines</h1>
      <ul className="space-y-3">
        {data.map((m) => (
          <li key={m.name} className="rounded-lg border">
            <button
              className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left hover:bg-accent/50"
              onClick={() => open(m.name)}
            >
              <Mark look={look(m)} />
              <span className="min-w-0">
                <span className="font-medium">{m.name}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {[word(m), waiting(m), m.facts.description || m.facts.os]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </span>
              <ChevronRight className="ml-auto h-4 w-4 shrink-0 text-muted-foreground" />
            </button>
            {m.online && (
              <div className="px-4 pb-4">
                <Resources
                  rows={m.resources.filter(
                    (r) => ['cpu', 'memory', 'gpu', 'vram'].includes(r.kind) || r.level > 0,
                  )}
                />
              </div>
            )}
          </li>
        ))}
      </ul>
    </>
  )
}

const waiting = ({ openAlerts: { critical, high, warn } }: MachineSummary) =>
  critical + high ? `${critical + high} serious alerts open` : warn ? `${warn} warnings open` : ''

function Machine({ name }: { name: string }) {
  const open = useUIStore((s) => s.openMachines)
  const client = useQueryClient()
  const { data: m, error } = useQuery({
    queryKey: ['machine', name],
    queryFn: () => machinesApi.get(name),
    refetchInterval: 5_000,
  })
  const forget = useMutation({
    mutationFn: () => machinesApi.forget(name),
    onSuccess: () => {
      open('')
      return client.invalidateQueries({ queryKey: ['machines'] })
    },
  })
  const crumb = (
    <button
      className="cursor-pointer text-xs text-muted-foreground hover:text-foreground"
      onClick={() => open('')}
    >
      Machines
    </button>
  )
  if (!m) {
    return error ? (
      <>
        {crumb}
        <p className="mt-2 text-sm">No machine called {name} reports here.</p>
      </>
    ) : null
  }
  const { facts } = m
  return (
    <div className="space-y-8">
      <header>
        {crumb}
        <div className="flex items-center gap-2">
          <Mark look={look(m)} className="h-5 w-5" />
          <h1 className="text-lg font-semibold">{m.name}</h1>
          <span className="text-sm text-muted-foreground">{word(m)}</span>
          {!m.online && may('delete') && (
            <Button
              variant="outline"
              size="xs"
              className="ml-auto"
              disabled={forget.isPending}
              onClick={() => forget.mutate()}
            >
              Forget this machine
            </Button>
          )}
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          {[
            facts.description,
            !facts.description.includes(facts.os) && facts.os,
            facts.uptime && `up ${span(facts.uptime * 1000)}`,
            facts.load.length && `load ${facts.load.map((v) => v.toFixed(1)).join(' ')}`,
            facts.cpus && `${facts.cpus} threads`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
        {m.errors.map((e) => (
          <p key={e} className="mt-1 flex items-center gap-1.5 text-sm">
            <Mark look="look" /> {e}
          </p>
        ))}
      </header>
      <section aria-label="Resources">
        <Resources rows={m.resources} />
      </section>
      <Alerts machine={m} />
      <Checks machine={m} />
      <Jobs machine={m} />
      <Requests rows={m.requests} />
    </div>
  )
}

/** Only what is not fine: the resources and jobs say the rest already. */
function Checks({ machine }: { machine: MachineDetail }) {
  const bad = machine.checks.filter((c) => c.level > 0).sort((a, b) => b.level - a.level)
  if (!bad.length) return null
  return (
    <section aria-labelledby="checks">
      <h2 id="checks" className="mb-2 text-sm font-semibold">
        Checks that are not fine
      </h2>
      <ul className="space-y-1 text-sm">
        {bad.map((c) => (
          <li key={`${c.check} ${c.text}`} className="flex gap-2">
            <Mark look={ofLevel(c.level)} label={LEVEL[c.level]} className="mt-0.5" />
            <span className="w-20 shrink-0">{c.check}</span>
            <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{c.text}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

const STATE: Record<MachineRequest['state'], string> = {
  waiting: 'waiting for the machine',
  sent: 'under way',
  done: 'done',
  failed: 'not done',
  expired: 'expired',
  unanswered: 'no answer',
}

function Requests({ rows }: { rows: MachineRequest[] }) {
  if (!rows.length) return null
  return (
    <section aria-labelledby="requests">
      <h2 id="requests" className="mb-2 text-sm font-semibold">
        Asked from here
      </h2>
      <ul className="space-y-1 text-sm">
        {rows.slice(0, 15).map((r) => (
          <li key={r.id} className="flex flex-wrap gap-x-2">
            <span>
              {r.verb} {r.target.replace(/^(user|container):/, '')}
            </span>
            <span className="text-muted-foreground">
              {STATE[r.state]}, {r.by}, {ago(r.askedAt)}
              {r.message && r.state !== 'done' && `: ${r.message}`}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

function HowTo() {
  return (
    <div className="max-w-prose space-y-3 text-sm">
      <Server className="h-6 w-6 text-muted-foreground" />
      <h1 className="text-lg font-semibold">No machine reports yet</h1>
      <p>
        A machine shows its load, services, timers, containers and alerts here once{' '}
        <code>twindash</code> runs on it and has a token.
      </p>
      <ol className="list-decimal space-y-1 pl-5">
        <li>
          In Settings, under Access, create a token with the role “Report on one machine”, and save
          it on the machine as <code>~/.config/twindash/observe-ai.token</code>, readable by you
          only.
        </li>
        <li>
          In the machine’s file, set <code>[observe] url</code> to this address:{' '}
          <code>{window.location.origin}</code>
        </li>
        <li>
          Run <code>twindash report install</code> there.
        </li>
      </ol>
      <p className="text-muted-foreground">
        The machine calls this server, never the other way round. What may be started or stopped
        from here is up to the machine’s own file.
      </p>
    </div>
  )
}
