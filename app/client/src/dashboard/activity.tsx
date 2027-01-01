import { useMemo } from 'react'
import type { Activity } from './explorer'
import { period } from './explorer'

/** Literal, case-insensitive hits, escaped by React. */
export function Highlight({ text, query }: { text: string; query: string }) {
  if (!query.trim()) return <>{text}</>
  const terms = query
    .trim()
    .split(/\s+/)
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .sort((a, b) => b.length - a.length)
  return (
    <>
      {text.split(new RegExp('(' + terms.join('|') + ')', 'ig')).map((t, i) =>
        i % 2 ? (
          <mark className="ex-hit" key={i}>
            {t}
          </mark>
        ) : (
          t
        ),
      )}
    </>
  )
}

export function heatColor(value: number, max: number, alarm = false) {
  if (!value || !max) return 'var(--ex-empty, var(--muted))'
  const ratio = Math.min(1, Math.log1p(value) / Math.log1p(max))
  return alarm
    ? 'hsl(9 84% ' + (28 + ratio * 36) + '%)'
    : 'hsl(' + (215 - ratio * 52) + ' 74% ' + (25 + ratio * 30) + '%)'
}

export function HeatStrip({
  cells,
  scale = Math.max(...cells),
  data,
  metric = 'Events',
  select,
  selected,
  alarm = false,
  compact = false,
  label,
}: {
  cells: number[]
  scale?: number
  data: Pick<Activity, 'start' | 'step'>
  metric?: string
  select?: (i: number) => void
  selected?: number
  alarm?: boolean
  compact?: boolean
  label?: string
}) {
  return (
    <div className={'ex-strip' + (compact ? ' compact' : '')}>
      {cells.map((v, i) => {
        const style = { background: heatColor(v, scale, alarm) }
        if (compact) return <span key={i} style={style} />
        const title = period(data, i) + ' · ' + v.toLocaleString() + ' ' + metric.toLowerCase()
        return select ? (
          <button
            key={i}
            style={style}
            title={title}
            aria-label={label ? label + ' · ' + title : title}
            aria-pressed={selected === i}
            disabled={!v}
            onClick={() => select(i)}
          />
        ) : (
          <span key={i} title={title} style={style} />
        )
      })}
    </div>
  )
}

// Session and review strips use the extent of the visible results. These
// counts reflect display filters and grouping, unlike the raw explorer counts.
export function bucketTimes(times: number[], bins = 24) {
  let start = Infinity,
    end = -Infinity
  for (const t of times) {
    start = Math.min(start, t)
    end = Math.max(end, t)
  }
  if (!times.length) start = end = 0
  const step = Math.max(1, Math.ceil((end - start + 1) / bins))
  const cells: number[] = Array(bins).fill(0)
  const first: number[] = Array(bins).fill(-1)
  times.forEach((t, i) => {
    const b = Math.floor((t - start) / step)
    cells[b]++
    if (first[b] === -1 || t < times[first[b]]) first[b] = i
  })
  return { start, step, cells, first }
}

export function TimeStrip({
  times,
  jump,
  metric,
}: {
  times: number[]
  jump: (index: number) => void
  metric: string
}) {
  const data = useMemo(() => bucketTimes(times), [times])
  if (times.length < 2) return null
  return (
    <HeatStrip cells={data.cells} data={data} metric={metric} select={(i) => jump(data.first[i])} />
  )
}
