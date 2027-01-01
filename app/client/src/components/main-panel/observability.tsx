import { useQuery } from '@tanstack/react-query'
import { Activity, ChartNoAxesColumn } from 'lucide-react'
import { apiFetch } from '@/lib/tenant'
import { useUIStore } from '@/stores/ui-store'

export type Panel = 'insights' | 'telemetry'

export function ObservationLinks({ collapsed }: { collapsed: boolean }) {
  const here = useUIStore((s) => s.observationPage)
  return (
    <>
      {(['insights', 'telemetry'] as const).map((id) => {
        const Label = id === 'insights' ? ChartNoAxesColumn : Activity
        const name = id === 'insights' ? 'Insights' : 'Telemetry'
        return (
          <a
            key={id}
            href={'#/~' + id}
            aria-label={name}
            aria-current={here === id ? 'page' : undefined}
            title={name}
            className={
              'flex items-center gap-2 rounded-md text-sm hover:bg-sidebar-accent aria-[current=page]:bg-accent ' +
              (collapsed ? 'mx-auto my-1 h-7 w-7 justify-center' : 'mx-2 my-1 h-8 px-2')
            }
          >
            <Label className="h-3.5 w-3.5 text-muted-foreground" />
            {!collapsed && name}
          </a>
        )
      })}
    </>
  )
}

const sources = {
  insights: [
    [
      'All sessions',
      '/insights/status',
      [
        ['Sessions', 'sessions'],
        ['Events', 'events'],
        ['Projects', 'projects'],
      ],
    ],
    [
      'Last 24 hours',
      '/insights/summary?window=24h',
      [
        ['Prompts', 'prompts'],
        ['Tool calls', 'tool_calls'],
        ['Failures', 'failures'],
        ['Denials', 'denials'],
      ],
    ],
  ],
  telemetry: [
    [
      'Prometheus',
      '/telemetry/metrics?query=claude_code_token_usage_tokens_total',
      [['Token series', 'series_total']],
    ],
    ['Elasticsearch', '/telemetry/logs', [['Matching logs', 'total']]],
    ['Phoenix', '/telemetry/traces', [['Recent traces', 'returned']]],
  ],
} as const

function Reading({ source }: { source: (typeof sources)[Panel][number] }) {
  const [title, path, fields] = source
  const { data, isPending, isError, refetch, dataUpdatedAt } = useQuery({
    queryKey: ['observation', path],
    queryFn: async () => {
      const r = await apiFetch(path)
      if (!r.ok) throw Error('Request failed')
      return (await r.json()) as Record<string, unknown>
    },
    refetchInterval: 60000,
    retry: false,
  })
  const available = data && !isError && data.available !== false
  const tools = Object.entries((data?.tool_calls_by_tool ?? {}) as Record<string, number>)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
  return (
    <section className="rounded-lg border p-5 space-y-4">
      <div className="flex items-center justify-between gap-4">
        <h2 className="font-medium">{title}</h2>
        <button
          onClick={() => void refetch()}
          className="text-xs text-muted-foreground hover:underline"
          title="Refresh"
        >
          {isPending
            ? 'Loading…'
            : available
              ? 'Updated ' + new Date(dataUpdatedAt).toLocaleTimeString()
              : 'Unavailable · Retry'}
        </button>
      </div>
      {available && (
        <dl className="flex gap-8 flex-wrap">
          {fields.map(([label, key]) => (
            <div key={key}>
              <dt className="text-sm text-muted-foreground">{label}</dt>
              <dd className="text-2xl font-semibold tabular-nums">
                {typeof data[key] === 'number' ? data[key].toLocaleString() : '—'}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {available && data.transcript_stats_enabled === false && (
        <p className="text-xs text-muted-foreground">
          Transcript cost estimates are disabled. Open a session to inspect reported token usage.
        </p>
      )}
      {available && tools.length > 0 && (
        <div className="pt-3 border-t space-y-2">
          <h3 className="text-sm">Most used tools</h3>
          {tools.map(([name, n]) => (
            <div
              key={name}
              className="grid grid-cols-[minmax(5rem,1fr)_2fr_4rem] gap-3 items-center text-xs"
            >
              <span className="truncate" title={name}>
                {name}
              </span>
              <div className="rounded bg-muted">
                <div
                  className="h-2 rounded bg-teal-500"
                  style={{ width: (100 * n) / tools[0][1] + '%' }}
                />
              </div>
              <span className="text-right tabular-nums">{n.toLocaleString()}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

export function Observability({ page }: { page: Panel }) {
  return (
    <main className="overflow-auto flex-1">
      <div className="mx-auto max-w-4xl space-y-5 p-6">
        <h1 className="text-2xl font-semibold">{page === 'insights' ? 'Insights' : 'Telemetry'}</h1>
        {page === 'telemetry' && (
          <p className="text-sm text-muted-foreground">
            Only data for this tenant appears here. A zero means the store replied with no matches.
          </p>
        )}
        {sources[page].map((source) => (
          <Reading key={source[1]} source={source} />
        ))}
      </div>
    </main>
  )
}
