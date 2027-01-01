import type { Resource } from '@/lib/machines-api'
import { formatBytes } from '@/lib/format-bytes'
import { cn } from '@/lib/utils'
import { barColor, Mark, ofLevel } from './level'

function detail(r: Resource): string {
  if (r.used !== null && r.total !== null) {
    return `${formatBytes(r.used)} of ${formatBytes(r.total)}`
  }
  return [r.temp && `${Math.round(r.temp)} °C`, r.power && `${Math.round(r.power)} W`, r.note]
    .filter(Boolean)
    .join(', ')
}

/** How much of each thing is in use. */
export function Resources({ rows }: { rows: Resource[] }) {
  if (!rows.length) return null
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-x-6 gap-y-4">
      {rows.map((r) => (
        <li key={`${r.kind} ${r.name}`} title={r.note || undefined}>
          <div className="flex items-center justify-between gap-2 text-sm">
            <span className="flex min-w-0 items-center gap-1.5">
              {r.level > 0 && (
                <Mark
                  look={ofLevel(r.level)}
                  label={r.level === 2 ? 'Critical' : 'High'}
                  className="h-3.5 w-3.5"
                />
              )}
              <span className="truncate">{r.name}</span>
            </span>
            <span className="font-medium tabular-nums">
              {r.pct === null ? '–' : `${Math.round(r.pct)}%`}
            </span>
          </div>
          <div
            className="my-1 h-1.5 overflow-hidden rounded-full bg-muted"
            role="meter"
            aria-label={r.name}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(r.pct ?? 0)}
          >
            <div
              className={cn('h-full rounded-full', barColor[r.level])}
              style={{ width: `${Math.min(100, Math.max(0, r.pct ?? 0))}%` }}
            />
          </div>
          <div className="truncate text-xs text-muted-foreground">{detail(r) || '\u00a0'}</div>
        </li>
      ))}
    </ul>
  )
}
