import { Highlight, TimeStrip } from '@/dashboard/activity'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Grid3x3, RotateCcw, Search, ChevronRight, X, ShieldAlert } from 'lucide-react'
import {
  groupEvents,
  distinctEvents,
  filterDefaults,
  levels,
  priorities,
  sortGroups,
  states,
  type Group,
  type Pin,
} from './review-model'
import { ReviewMap } from './review-map'
import { dateText } from '@/dashboard/explorer'
import type { Disposition, Level } from '@/hooks/use-review'
import './review.css'
import { review, useReview, type Entry } from '@/hooks/use-review'

export function ReviewLink({ collapsed }: { collapsed: boolean }) {
  const status = useReview()
  if (!status) return null
  return (
    <a
      href="#/~review"
      title={
        String(status.urgent ?? 0) +
        ' open high-priority findings · ' +
        status.total +
        ' flagged events'
      }
      className="mx-2 px-2 py-2 flex items-center gap-2 rounded text-sm bg-amber-500/10 text-amber-800 dark:text-amber-300"
    >
      <ShieldAlert size={15} />
      {!collapsed && (
        <>
          Sensitive data{' '}
          <span className="ml-auto tabular-nums">
            {status.urgent?.toLocaleString() ?? '—'} high
          </span>
        </>
      )}
    </a>
  )
}

function SourceText({ value, ranges = [] }: { value: unknown; ranges?: [number, number][] }) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  const parts = []
  let start = 0
  for (const [left, right] of ranges) {
    parts.push(
      text.slice(start, left),
      <mark key={left} className="ex-hit">
        {text.slice(left, right)}
      </mark>,
    )
    start = right
  }
  return (
    <>
      {parts}
      {text.slice(start)}
    </>
  )
}

function Original({ entry, finding }: { entry: Entry; finding: string }) {
  const ref = useRef<HTMLElement>(null)
  const match = useReview('?id=' + entry.id + '&finding=' + encodeURIComponent(finding))?.matches?.[
    entry.id
  ]
  return (
    <section ref={ref} className="min-w-0 space-y-3">
      <h2 className="font-medium">
        {entry.provider} · {entry.project} · {entry.tool || entry.hook} · #{entry.id}
      </h2>
      <p className="text-xs text-muted-foreground">
        {new Date(entry.at).toLocaleString()} · {entry.reasons.join(', ')}
      </p>
      <a
        href={'?event=' + entry.id + '#/_/' + encodeURIComponent(entry.session)}
        className="text-sm underline"
      >
        Open event in session ↗
      </a>
      {!!Object.keys(match?.ranges ?? {}).length && (
        <button
          className="ml-4 underline"
          onClick={() => ref.current?.querySelector('mark')?.scrollIntoView({ block: 'center' })}
        >
          Jump to highlighted match
        </button>
      )}
      {match ? (
        match.fields.map((field) => {
          const text = match.values[field]
          return (
            <div key={field} className="mt-4">
              <h3 className="text-xs font-semibold mb-2 text-amber-800 dark:text-amber-300">
                {field}
              </h3>
              {text == null ? (
                <p className="text-sm">Original unavailable from this source.</p>
              ) : (
                <pre className="p-3 rounded bg-muted text-xs whitespace-pre-wrap break-all select-text">
                  <SourceText value={text} ranges={match.ranges?.[field]} />
                </pre>
              )}
            </div>
          )
        })
      ) : (
        <p>Loading original…</p>
      )}
    </section>
  )
}

const kinds = {
  value: 'Exact match',
  call: 'Tool call',
  rule: 'Rule summary',
  event: 'Single event',
}
const storageText = {
  present: 'Exact text found in this saved payload',
  absent: 'Original available · exact text absent from this saved payload',
  unknown: 'Storage unknown · no exact value to compare',
}

function Details({
  group,
  initial,
  refresh,
}: {
  group: Group
  initial: number
  refresh: () => void
}) {
  const [eventId, choose] = useState(initial)
  const detail = useRef<HTMLElement>(null)
  useEffect(() => {
    detail.current
      ?.querySelector('.rv-rows button[aria-current="true"]')
      ?.scrollIntoView({ block: 'nearest' })
  }, [eventId])
  const [saving, save] = useState(false)
  const [error, fail] = useState(false)
  const [reveal, show] = useState(false)
  const selected = group.hits.find((h) => h.entry.id === eventId) ?? group.hits[0]
  const { entry, signal } = selected
  const position = group.hits.indexOf(selected)
  const begin = Math.floor(position / 25) * 25
  const jump = (index: number) => {
    choose(group.hits[index].entry.id)
    show(false)
  }
  const count = group.hits.length
  const sessions = new Set(group.hits.map((h) => h.entry.session))
  const transfer = group.hits.filter((h) => h.signal.via).length
  const stored = group.hits.filter((h) => h.signal.storage === 'present').length
  const downloads = group.hits.filter((h) => h.entry.exportedAt).length
  const update = async (status: Disposition) => {
    save(true)
    fail(false)
    try {
      await review('/decision', 'POST', { id: group.id, status, lastId: group.lastId })
      refresh()
    } catch {
      fail(true)
      refresh()
    } finally {
      save(false)
    }
  }
  return (
    <section ref={detail} className="rv-details">
      <div className="rv-line">
        <span className={'rv-tag ' + group.level}>{priorities[group.level]}</span>
        <span>{kinds[group.kind]}</span>
        <select
          className="ml-auto"
          aria-label="Finding status"
          disabled={saving}
          value={group.status}
          onChange={(e) => update(e.target.value as Disposition)}
        >
          {Object.entries(states).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <h2>{group.label}</h2>
      <p>
        {count.toLocaleString()} matching events · {sessions.size} sessions ·{' '}
        {dateText(group.oldest)} – {dateText(group.newest)}
      </p>
      {group.reopened && <p>New activity reopened this finding.</p>}
      <p className="rv-hint">
        Status covers all {group.count.toLocaleString()} events in this group, including filtered
        events. Remediated records your decision only.
      </p>
      {error && <p role="alert">Could not save. Check the latest occurrence and retry.</p>}
      <div className="rv-box">
        <div className="rv-line">
          <b>Exposure evidence</b>
          <span className="ml-auto">Event #{entry.id}</span>
        </div>
        <p>{storageText[signal.storage]}</p>
        <p>
          {signal.via ?? 'No local model transfer identified'} ·{' '}
          {entry.exportedAt
            ? 'Log download requested ' + dateText(entry.exportedAt)
            : 'No download recorded this review'}
        </p>
        <p className="rv-hint">
          Across these events · {stored} exact stored matches · {transfer} model transfers ·{' '}
          {downloads} download requests. External sharing is unknown.
        </p>
      </div>
      {count > 1 && (
        <div className="rv-occurrences">
          <div className="rv-line">
            <b>Occurrences</b>
            <span>
              {position + 1} / {count}
            </span>
            {count > 25 && (
              <>
                <button className="ml-auto" disabled={begin === 0} onClick={() => jump(begin - 25)}>
                  Previous
                </button>
                <button disabled={begin + 25 >= count} onClick={() => jump(begin + 25)}>
                  Next
                </button>
              </>
            )}
          </div>
          <TimeStrip metric="Occurrences" times={group.hits.map((h) => h.entry.at)} jump={jump} />
          <div className="rv-rows" key={begin}>
            {group.hits.slice(begin, begin + 25).map(({ entry: e }) => (
              <button
                key={e.id}
                aria-current={e.id === entry.id}
                onClick={() => {
                  choose(e.id)
                  show(false)
                }}
              >
                <span className="truncate">
                  {e.provider} · {e.project} · {e.tool || e.hook}
                </span>
                <span className="shrink-0">
                  {dateText(e.at)} · #{e.id}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="rv-line">
        <button className="rv-reveal" aria-expanded={reveal} onClick={() => show(!reveal)}>
          <ChevronRight size={15} className={reveal ? 'rotate-90' : ''} />
          {reveal ? 'Hide original' : 'Inspect original'} · #{entry.id}
        </button>
        <span>{entry.found.length ? 'Source available' : 'Original unavailable'}</span>
      </div>
      <p className="rv-hint">
        {entry.hook} · {entry.fields.join(', ') || 'Unlisted fields'} · {entry.reasons.join(', ')}
      </p>
      {reveal ? (
        <Original entry={entry} key={entry.id} finding={group.id} />
      ) : (
        <a
          className="underline"
          href={'?event=' + entry.id + '#/_/' + encodeURIComponent(entry.session)}
        >
          Open event in session ↗
        </a>
      )}
    </section>
  )
}

export function ReviewPage() {
  const status = useReview()
  const data = useReview('?list=1', !!status, status?.revision)
  const client = useQueryClient()
  const [filters, filter] = useState(filterDefaults)
  const [selection, select] = useState<string>()
  const [page, setPage] = useState(0)
  const [map, showMap] = useState(false)
  const [pin, pick] = useState<Pin>()
  const [ending, end] = useState(false)
  const [endError, setEndError] = useState(false)
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['local-review', ''] })
  }
  const set = (change: Partial<typeof filterDefaults>) => {
    filter((old) => ({ ...old, ...change }))
    setPage(0)
    select(undefined)
    pick(undefined)
  }
  const groups = useMemo(
    () => (data?.entries && data.findings ? groupEvents(data.entries, data.findings, filters) : []),
    [data, filters],
  )
  const sorted = useMemo(() => sortGroups(groups, filters), [groups, filters])
  const rows = useMemo(
    () =>
      pin && data?.entries && data.findings
        ? sortGroups(groupEvents(data.entries, data.findings, filters, pin), filters)
        : sorted,
    [data, pin, sorted, filters],
  )
  const events = useMemo(() => distinctEvents(rows), [rows])
  const providers = useMemo(
    () => [...new Set(data?.entries?.map((r) => r.provider))].sort(),
    [data],
  )
  const fields = useMemo(() => [...new Set(data?.entries?.flatMap((r) => r.fields))].sort(), [data])
  const selectedIndex = selection ? rows.findIndex((g) => g.id === selection) : -1
  const offset =
    (selectedIndex >= 0
      ? Math.floor(selectedIndex / 60)
      : Math.min(page, Math.max(0, Math.floor((rows.length - 1) / 60)))) * 60
  const active = rows[selectedIndex] ?? rows[offset]
  useEffect(() => {
    if (selection && !rows.some((g) => g.id === selection)) select(undefined)
  }, [selection, rows])
  if (!status)
    return (
      <main className="p-6">
        Sensitive data review is inactive or unavailable for this browser.
      </main>
    )
  const selector = (key: keyof typeof filters, label: string, options: Record<string, string>) => (
    <select
      value={filters[key]}
      aria-label={label}
      onChange={(e) => set({ [key]: e.target.value })}
    >
      {Object.entries(options).map(([id, name]) => (
        <option key={id} value={id}>
          {name}
        </option>
      ))}
    </select>
  )
  return (
    <main className="rv">
      <header>
        <div className="rv-line">
          <h1>Sensitive data</h1>
          <span>
            {status.total?.toLocaleString()} flagged events · {status.matched?.toLocaleString()}{' '}
            with originals
          </span>
          <span className="ml-auto text-amber-600 dark:text-amber-300">
            Originals until {new Date(status.expires!).toLocaleTimeString()}
          </span>
          <button
            onClick={async () => {
              if (!ending) {
                end(true)
                return
              }
              try {
                await review('/end', 'POST')
                location.assign(location.pathname + '?conversation=1')
              } catch {
                setEndError(true)
              }
            }}
          >
            {ending ? 'End for all tabs?' : 'End review'}
          </button>
          {ending && <button onClick={() => end(false)}>Cancel</button>}
          {endError && <span role="alert">Could not end review</span>}
        </div>
        <div className="rv-cards">
          {levels.map((level) => {
            const list = groups.filter((g) => g.level === level)
            return (
              <button
                key={level}
                className={level}
                aria-pressed={filters.level === level}
                onClick={() => set({ level: filters.level === level ? '' : level })}
              >
                <span>
                  <i />
                  {priorities[level]}
                </span>
                <b>{data ? list.length.toLocaleString() : '…'}</b>
                <small>
                  {list.filter((g) => g.status === 'open').length.toLocaleString()} open ·{' '}
                  {distinctEvents(list).length.toLocaleString()} events
                </small>
              </button>
            )
          })}
        </div>
        <div className="rv-line rv-filter">
          <label>
            <Search size={14} />
            <input
              type="search"
              aria-label="Search flagged metadata"
              maxLength={180}
              placeholder="Find a flag, project, tool or event ID…"
              value={filters.term}
              onChange={(e) => set({ term: e.target.value })}
            />
          </label>
          {selector('state', 'Review status', { '': 'All statuses', ...states })}
          {selector(
            'provider',
            'Provider',
            Object.fromEntries([['', 'All agents'], ...providers.map((p) => [p, p])]),
          )}
          {selector(
            'field',
            'Field',
            Object.fromEntries([['', 'All fields'], ...fields.map((p) => [p, p])]),
          )}
          {selector('evidence', 'Exposure', {
            '': 'All evidence',
            present: 'Exact text stored',
            absent: 'Absent in payload',
            unknown: 'Unknown storage',
            model: 'Ollama transfer',
            download: 'Download requested',
          })}
          {selector('availability', 'Availability', {
            '': 'All sources',
            found: 'Original available',
            missing: 'Missing fields',
          })}
        </div>
        {map && (
          <ReviewMap
            groups={sorted}
            pin={pin}
            pick={(p) => {
              pick(p)
              setPage(0)
              select(undefined)
            }}
          />
        )}
        <div className="rv-line">
          <b>{rows.length.toLocaleString()} groups</b>
          <span>
            {rows.filter((g) => g.kind === 'value').length.toLocaleString()} distinct values ·{' '}
            {events.length.toLocaleString()} events
          </span>
          {filters.level && (
            <button onClick={() => set({ level: '' })}>
              {priorities[filters.level as Level]} <X size={12} />
            </button>
          )}
          <div className="ml-auto flex gap-2">
            {' '}
            <button
              aria-pressed={map}
              onClick={() => {
                showMap(!map)
                pick(undefined)
              }}
            >
              <Grid3x3 size={13} />
              Heat map
            </button>
            <button
              aria-label="Reset filters"
              title="Reset filters"
              onClick={() => set(filterDefaults)}
            >
              <RotateCcw size={13} />
            </button>
            {selector('sort', 'Sort flags', {
              risk: 'Priority',
              count: 'Most occurrences',
              new: 'Newest',
              old: 'Oldest',
              fields: 'Most fields',
            })}
          </div>
        </div>
      </header>
      {!data ? (
        <div className="p-6">Loading local findings…</div>
      ) : !active ? (
        <div className="p-6">
          No matching findings. <button onClick={() => set(filterDefaults)}>Reset filters</button>
        </div>
      ) : (
        <div className="rv-content">
          <nav aria-label="Findings">
            {rows.length > 60 && (
              <div className="rv-paging">
                <button
                  disabled={offset === 0}
                  onClick={() => {
                    setPage(offset / 60 - 1)
                    select(undefined)
                  }}
                >
                  Previous
                </button>
                <span>
                  {offset + 1}–{Math.min(offset + 60, rows.length)} / {rows.length}
                </span>
                <button
                  disabled={offset + 60 >= rows.length}
                  onClick={() => {
                    setPage(offset / 60 + 1)
                    select(undefined)
                  }}
                >
                  Next
                </button>
              </div>
            )}
            <div className="rv-list" key={offset + JSON.stringify(filters)}>
              {rows.slice(offset, offset + 60).map((g) => {
                const r = g.hits[0].entry
                const ordinal = r.signals.findIndex((s) => s.id === g.id) + 1
                return (
                  <button
                    key={g.id}
                    className={g.level}
                    onClick={() => select(g.id)}
                    aria-current={active.id === g.id}
                  >
                    <div>
                      <i />
                      <strong className="truncate">
                        <Highlight text={g.label} query={filters.term} />
                      </strong>
                      <b>{g.hits.length.toLocaleString()}</b>
                    </div>
                    <div className="truncate">
                      <Highlight
                        text={[r.provider, r.project, r.tool || r.hook].join(' · ')}
                        query={filters.term}
                      />
                    </div>
                    <div>
                      <span>
                        {states[g.status]} · #<Highlight text={String(r.id)} query={filters.term} />
                        {r.signals.length > 1 ? ' · ' + ordinal + '/' + r.signals.length : ''}
                      </span>
                      <span className="ml-auto">{dateText(g.newest)}</span>
                    </div>
                  </button>
                )
              })}
            </div>
          </nav>
          <Details
            key={active.id}
            group={active}
            initial={active.hits[0].entry.id}
            refresh={() => {
              select(active.id)
              refresh()
            }}
          />
        </div>
      )}
    </main>
  )
}
