import { useState } from 'react'
import { ShieldAlert } from 'lucide-react'
import { review, useReview, type Entry } from '@/hooks/use-review'

export function ReviewLink({ collapsed }: { collapsed: boolean }) {
  const status = useReview()
  if (!status) return null
  return (
    <a
      href="#/~review"
      title="Sensitive data review"
      className="mx-2 px-2 py-2 flex items-center gap-2 rounded text-sm bg-amber-500/10 text-amber-800 dark:text-amber-300"
    >
      <ShieldAlert size={15} />
      {!collapsed && (
        <>
          Sensitive data{' '}
          <span className="ml-auto tabular-nums">{status.total?.toLocaleString()}</span>
        </>
      )}
    </a>
  )
}

function Original({ entry }: { entry: Entry }) {
  const match = useReview('?id=' + entry.id)?.matches?.[entry.id]
  return (
    <section className="flex-1 min-w-0 overflow-auto p-5 space-y-4">
      <h2 className="font-medium">
        {entry.provider} · {entry.hook} · #{entry.id}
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
                  {typeof text === 'string' ? text : JSON.stringify(text, null, 2)}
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

export function ReviewPage() {
  const status = useReview()
  const entries = useReview('?list=1', !!status, status?.version)?.entries
  const [selected, select] = useState<number>()
  const [provider, setProvider] = useState('')
  const [field, setField] = useState('')
  const [availability, setAvailability] = useState('')
  const [limit, setLimit] = useState(100)
  const [ending, setEnding] = useState(false)
  if (!status)
    return (
      <main className="p-6">
        Sensitive data review is inactive or unavailable for this browser.
      </main>
    )
  const rows = (entries ?? []).filter(
    (r) =>
      (!provider || r.provider === provider) &&
      (!field || r.fields.includes(field)) &&
      (!availability ||
        (availability === 'missing' ? r.found.length < r.fields.length : r.found.length > 0)),
  )
  const entry = rows.find((r) => r.id === selected) ?? rows[0]
  return (
    <main className="min-w-0 flex-1 flex flex-col overflow-hidden">
      <header className="p-4 border-b space-y-3">
        <div className="flex items-center gap-4">
          <h1 className="text-lg font-semibold">Sensitive data</h1>
          <span className="text-xs text-amber-800 dark:text-amber-300">
            Original values visible until {new Date(status.expires!).toLocaleString()}
          </span>
          <button
            className="ml-auto border px-3 py-1 rounded text-sm"
            onClick={async () => {
              if (!ending) {
                setEnding(true)
                return
              }
              await review('/end', 'POST')
              location.assign(location.pathname + '?conversation=1')
            }}
          >
            {ending ? 'End for all local tabs?' : 'End review'}
          </button>
        </div>
        <p className="text-sm">
          {status.total?.toLocaleString()} flagged events · {status.matched?.toLocaleString()} with
          originals. Pattern matches can include examples and ordinary code.
        </p>
        <div className="flex gap-3 items-center flex-wrap text-sm">
          <select
            className="border rounded p-1 bg-background"
            aria-label="Provider"
            value={provider}
            onChange={(e) => setProvider(e.target.value)}
          >
            <option value="">All providers</option>
            {[...new Set(entries?.map((r) => r.provider))].sort().map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
          <select
            className="border rounded p-1 bg-background"
            aria-label="Field"
            value={field}
            onChange={(e) => setField(e.target.value)}
          >
            <option value="">All fields</option>
            {[...new Set(entries?.flatMap((r) => r.fields))].sort().map((f) => (
              <option key={f}>{f}</option>
            ))}
          </select>
          <select
            className="border rounded p-1 bg-background"
            aria-label="Availability"
            value={availability}
            onChange={(e) => setAvailability(e.target.value)}
          >
            <option value="">All matches</option>
            <option value="found">Original available</option>
            <option value="missing">Missing fields</option>
          </select>
          <span className="text-muted-foreground text-xs">
            {rows.length.toLocaleString()} results
          </span>
        </div>
      </header>
      <div className="flex flex-1 overflow-hidden">
        <nav aria-label="Flagged events" className="w-2/5 max-w-sm overflow-y-auto border-r">
          {rows.slice(0, limit).map((r) => (
            <button
              key={r.id}
              onClick={() => select(r.id)}
              aria-current={r.id === entry?.id ? 'true' : undefined}
              className="w-full text-left px-4 py-3 border-b hover:bg-accent aria-current:bg-accent"
            >
              <span className="text-sm">
                {r.provider} · {r.hook}
              </span>
              <span className="block text-xs text-muted-foreground">
                {new Date(r.at).toLocaleString()} · #{r.id}
              </span>
              <span className="text-xs text-amber-800 dark:text-amber-300">
                {r.fields.join(', ')}
                {!r.found.length ? ' · Unavailable' : ''}
              </span>
            </button>
          ))}
          {limit < rows.length && (
            <button className="p-4 underline" onClick={() => setLimit(limit + 100)}>
              Show more
            </button>
          )}
        </nav>
        {entry ? (
          <Original key={entry.id} entry={entry} />
        ) : (
          <p className="p-5">{entries ? 'No matching events' : 'Loading flagged events…'}</p>
        )}
      </div>
    </main>
  )
}
