import { useMemo, useState } from 'react'
import { Grid3x3, X, ArrowUpRight } from 'lucide-react'
import {
  indexActivity,
  dateText,
  metrics,
  nameOf,
  agentsOf,
  projectOf,
  projectKey,
  period,
  series,
  useExplorer,
  type Metric,
  type Activity,
} from './explorer'
import { HeatStrip, Highlight, heatColor } from './activity'
import type { DashboardTheme, DashboardThemeProps } from './types'
import type { RecentSession } from '@/types'

const sum = (a: number[]) => a.reduce((n, v) => n + v, 0)
type Selection = { key: string; column: number; data: Activity; snapshot: RecentSession[] }

function HeatMap({ sessions, explorer, onOpenSession }: DashboardThemeProps) {
  const { group, metric, rank, search } = useExplorer()
  const [pin, setPin] = useState<Selection>()
  // Keep a clicked interval fixed while the live query slides forward.
  const data = pin?.data ?? explorer.activity
  const sample = pin?.snapshot ?? sessions
  const index = useMemo(
    () => (pin ? indexActivity(pin.data) : explorer.index),
    [pin, explorer.index],
  )
  const groups = useMemo(() => {
    if (!data) return []
    const grouped = new Map<string, { label: string; sessions: RecentSession[] }>()
    for (const s of sample) {
      const label =
        group === 'project'
          ? projectOf(s)
          : group === 'session'
            ? nameOf(s)
            : [...agentsOf(s)].sort().join(' + ')
      const key = group === 'project' ? projectKey(s) : group === 'session' ? s.id : label
      const g = grouped.get(key) ?? { label, sessions: [] }
      g.sessions.push(s)
      grouped.set(key, g)
    }
    const lane = (key: string, label: string, list: RecentSession[]) => {
      const cells = series(index, list, metric, data.bins)
      return { key, label, sessions: list, cells, total: sum(cells) }
    }
    const rows = Array.from(grouped, ([k, g]) => lane(k, g.label, g.sessions))
    if (rank !== 'sessions')
      rows.sort((a, b) => (rank === 'volume' ? b.total - a.total : a.label.localeCompare(b.label)))
    return [lane('', 'All matches', sample), ...rows]
  }, [sample, data, index, group, metric, rank])
  if (!data)
    return (
      <div className="ex-message">
        {explorer.error ? 'Activity counts unavailable. Try refreshing.' : 'Loading activity…'}
      </div>
    )
  const selected = groups.find((g) => g.key === pin?.key)
  const detail =
    pin && selected
      ? selected.sessions
          .map((s) => ({ s, n: index.get(s.id)?.[pin.column]?.[metric] ?? 0 }))
          .filter((r) => r.n > 0)
          .sort((a, b) => b.n - a.n)
      : []
  const max = Math.max(...groups.slice(1).map((g) => Math.max(...g.cells)))
  const alarm = metric === 'failures'
  return (
    <div className="ex-map">
      <div className="ex-options">
        <label>
          Measure{' '}
          <select
            value={metric}
            onChange={(e) => {
              setPin(undefined)
              useExplorer.setState({ metric: e.target.value as Metric })
            }}
          >
            {Object.entries(metrics).map(([id, label]) => (
              <option value={id} key={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Group by{' '}
          <select
            value={group}
            onChange={(e) => {
              setPin(undefined)
              useExplorer.setState({ group: e.target.value as typeof group })
            }}
          >
            <option value="project">Project</option>
            <option value="provider">Provider set</option>
            <option value="session">Session</option>
          </select>
        </label>
        <label>
          Order{' '}
          <select
            value={rank}
            onChange={(e) => useExplorer.setState({ rank: e.target.value as typeof rank })}
          >
            <option value="volume">Highest count</option>
            <option value="name">Name</option>
            <option value="sessions">Session order</option>
          </select>
        </label>
        <span className="ex-scale">
          0{' '}
          {[0, 0.12, 0.3, 0.55, 0.78, 1].map((r) => (
            <i
              key={r}
              style={{ background: heatColor(Math.expm1(r * Math.log1p(max)), max, alarm) }}
            />
          ))}{' '}
          {max.toLocaleString()} / cell
        </span>
      </div>
      {pin && (
        <div className="ex-detail">
          <div className="flex items-center gap-2">
            <b>{selected?.label}</b> · {period(pin.data, pin.column)} · {detail.length}{' '}
            {detail.length === 1 ? 'session' : 'sessions'}
            <button className="ml-auto flex items-center gap-1" onClick={() => setPin(undefined)}>
              Resume live <X size={14} />
            </button>
          </div>
          {detail.map(({ s, n }) => (
            <button className="ex-match" key={s.id} onClick={() => onOpenSession(s)}>
              <span className="truncate">
                <Highlight text={projectOf(s) + ' / ' + nameOf(s)} query={search} />
              </span>
              <b>
                {n.toLocaleString()}{' '}
                {n === 1
                  ? metrics[metric].toLowerCase().slice(0, -1)
                  : metrics[metric].toLowerCase()}{' '}
                <ArrowUpRight size={12} className="inline" />
              </b>
            </button>
          ))}
        </div>
      )}
      <div className="ex-grid-scroll">
        <div className="ex-grid">
          <div className="ex-lane ex-axis">
            <span>Local time</span>
            <div>
              {[0, 6, 12, 18].map((i) => (
                <span key={i}>{dateText(data.start + i * data.step)}</span>
              ))}
            </div>
            <span>Total</span>
          </div>
          {groups.map((g) => (
            <div key={g.key} className={'ex-lane' + (g.key === '' ? ' ex-sum' : '')}>
              <span title={g.label + ' · ' + g.sessions.length + ' sessions'} className="truncate">
                <Highlight text={g.label} query={search} />
              </span>
              <HeatStrip
                cells={g.cells}
                label={g.label}
                alarm={alarm}
                scale={max}
                metric={metrics[metric]}
                data={data}
                selected={pin?.key === g.key ? pin.column : undefined}
                select={(i) =>
                  setPin(
                    pin?.key === g.key && pin.column === i
                      ? undefined
                      : { key: g.key, column: i, data, snapshot: sample },
                  )
                }
              />
              <span>{g.total.toLocaleString()}</span>
            </div>
          ))}
        </div>
      </div>
      <footer>
        {groups[0]?.total
          ? 'Select a colored cell to inspect sessions.'
          : 'No ' + metrics[metric].toLowerCase() + ' in this window.'}{' '}
        {data.bins} intervals · logarithmic scale · totals saturate at the busiest group cell
      </footer>
    </div>
  )
}
export const heatMapTheme: DashboardTheme = {
  id: 'heat-map',
  name: 'Heat map',
  description: 'Compare activity by project, provider set or session',
  icon: Grid3x3,
  Component: HeatMap,
}
