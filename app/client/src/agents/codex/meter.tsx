import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  DialogClose,
} from '@/components/ui/dialog'
import type { EnrichedEvent, RawEvent } from '../types'

const num = (n: number) => n.toLocaleString()
const clock = (ts: number) =>
  new Date(ts).toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
const pct = (n: number, total: number) => (total ? ((100 * n) / total).toFixed(1) + '%' : '—')
const json = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2))
const val = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})
const pick = (v: unknown, k: string) => Number(val(v)[k] ?? 0)
type Entry = EnrichedEvent

// Keep original ids in storage. Prefer the model ledger over the replayable
// token_count snapshots. Other provider data passes through unchanged.
export function canonicalEvents(raw: RawEvent[]) {
  const ledgers = new Set(raw.filter((e) => e.hookName === 'CodexRequest').map((e) => e.agentId))
  if (!ledgers.size) return raw
  const prompts = raw.filter(
    (x) => x.hookName === 'UserPromptSubmit' && x.payload.source === 'codex-local',
  )
  const seen = new Set<string>()
  return raw.filter((e) => {
    if (!ledgers.has(e.agentId)) return true
    const p = e.payload
    if (e.hookName === 'AgentUsage' && p.source === 'codex') return false
    if (
      e.hookName === 'CodexInput' &&
      prompts.some(
        (q) =>
          q.agentId === e.agentId &&
          Math.abs(q.timestamp - e.timestamp) < 1000 &&
          q.payload.prompt === p.prompt,
      )
    )
      return false
    const key =
      e.hookName === 'CodexRequest'
        ? p.request_key
        : e.hookName === 'Stop' && p.source === 'codex-local'
          ? String(e.timestamp)
          : null
    if (!key) return true
    const id = e.agentId + '/' + e.hookName + '/' + key
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

type Source = {
  title: string
  text: string
  masked: boolean
  flagged?: boolean
  link?: number
  command?: string
}
function source(e: Entry | undefined, title: string, text: string): Source {
  return {
    title,
    text,
    masked: !!e?.payload.masked_fields,
    flagged: !!e?.payload.flagged_fields,
    link: e?.id,
  }
}
function report(events: readonly Entry[]) {
  const log = events
    .filter((e) => e.hookName === 'CodexRequest')
    .sort((a, b) => a.timestamp - b.timestamp)
  const tools = new Map<string, Entry>(),
    calls = new Map<string, Entry>()
  const prompts = events.filter(
    (x) => x.hookName === 'CodexInput' || x.hookName === 'UserPromptSubmit',
  )
  for (const e of events) {
    const map = e.hookName === 'PreToolUse' ? calls : tools
    if (!e.payload.tool_use_id) continue
    const id = String(e.payload.tool_use_id)
    if (!map.has(id) || e.payload.command_output || e.payload.result) map.set(id, e)
  }
  const turns = new Map<string, number>()
  let total = 0,
    cached = 0,
    out = 0
  let lastPrompt: Source | undefined
  return log.map((e, index) => {
    const p = e.payload
    const turn = String(p.turn_id ?? '')
    if (!turns.has(turn)) turns.set(turn, turns.size + 1)
    const refs = Array.isArray(p.input_refs) ? p.input_refs : []
    const inputs: Source[] = []
    for (const ref of refs) {
      if (ref.kind === 'prompt') {
        const entry = prompts.find((q) => Math.abs(q.timestamp - Date.parse(ref.at)) < 1000)
        lastPrompt = source(
          entry,
          'User prompt' + (ref.images ? ' · ' + ref.images + ' image(s)' : ''),
          String(entry?.payload.prompt ?? 'Prompt text unavailable'),
        )
        inputs.push(lastPrompt)
      } else if (ref.kind === 'tool') {
        const tool = tools.get(ref.id),
          call = calls.get(ref.id)
        const x = tool?.payload ?? {}
        const label = String(tool?.toolName ?? call?.toolName ?? 'Tool')
        const text = [x.command_output ?? json(x.result), x.command_stderr]
          .filter(Boolean)
          .join('\n')
        inputs.push({
          ...source(tool, 'Tool result · ' + label, text || 'No result text recorded.'),
          command: String(call?.payload.command_text ?? call?.payload.exec_script ?? ''),
          flagged: !!(tool?.payload.flagged_fields || call?.payload.flagged_fields),
          masked: !!(tool?.payload.masked_fields || call?.payload.masked_fields),
        })
      }
    }
    const input = pick(p.usage, 'input_tokens'),
      cache = pick(p.usage, 'cached_input_tokens'),
      output = pick(p.usage, 'output_tokens')
    total += input
    cached += cache
    out += output
    return {
      id: e.id,
      n: index + 1,
      ts: e.timestamp,
      input,
      cache,
      fresh: input - cache,
      output,
      total,
      cached,
      out,
      turn: turns.get(turn)!,
      inputs,
      lastPrompt,
      model: String(p.model ?? 'Codex'),
      recorded: pick(p.thread_usage, 'input_tokens'),
    }
  })
}
type Line = ReturnType<typeof report>[number]
const small = 'text-xs text-muted-foreground'
const control = 'border rounded-md px-2 py-1 text-xs hover:bg-muted disabled:opacity-40'
function Readout({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <p className={small}>{label}</p>
      <strong className="tabular-nums text-base">{num(value)}</strong>
    </div>
  )
}
function Selected({ r }: { r: Line }) {
  return (
    <section className="space-y-3 text-sm" aria-label="Request details">
      <div className="flex justify-between gap-3 flex-wrap">
        <strong>
          Request #{r.n} · {clock(r.ts)}
        </strong>
        <span className={small}>
          Turn {r.turn} · {r.model}
        </span>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 rounded-lg border p-3">
        <Readout label="Input" value={r.input} />
        <Readout label="Cached" value={r.cache} />
        <Readout label="Uncached" value={r.fresh} />
        <Readout label="Output" value={r.output} />
      </div>
      <div className={small}>
        Through #{r.n} · {num(r.total)} input · {num(r.cached)} cached · {num(r.total - r.cached)}{' '}
        uncached · {num(r.out)} output
      </div>
      {r.lastPrompt && !r.inputs.includes(r.lastPrompt) && (
        <div>
          <div className={small}>Most recent user prompt</div>
          <p className="max-h-28 overflow-auto whitespace-pre-wrap select-text break-words">
            {r.lastPrompt.text}
          </p>
        </div>
      )}
      <h4 className="font-medium">Visible inputs since the previous request</h4>
      {!r.inputs.length && (
        <p className={small}>
          No new prompt or tool result recorded. Prior conversation and session context can still be
          included.
        </p>
      )}
      {r.inputs.map((x, i) => (
        <div key={i} className="space-y-1">
          <div className="flex gap-2 flex-wrap items-center">
            <span className={small}>{x.title}</span>
            {(x.masked || x.flagged) && (
              <span className="text-xs text-amber-600 dark:text-amber-300">
                {x.flagged ? 'Flagged' : 'Masked'}
              </span>
            )}
            {x.link && (
              <a className="text-xs underline" href={'?event=' + x.link + window.location.hash}>
                Open event
              </a>
            )}
          </div>
          {x.command && (
            <details>
              <summary className="text-xs cursor-pointer underline">Show tool call</summary>
              <pre
                className="max-h-40 overflow-auto whitespace-pre-wrap select-text text-xs py-2"
                style={{ overflowWrap: 'anywhere' }}
              >
                {x.command}
              </pre>
            </details>
          )}
          <pre
            className="bg-muted rounded p-3 text-xs overflow-auto whitespace-pre-wrap select-text max-h-56"
            style={{ overflowWrap: 'anywhere' }}
          >
            {x.text}
          </pre>
        </div>
      ))}
      <p className={small}>
        These are recorded events in transcript order. Codex reports counts per request. It does not
        give a token count per message, file or tool result, or a complete copy of the assembled
        input.
      </p>
    </section>
  )
}

export function Meter({ events }: { events: readonly Entry[] }) {
  const rows = useMemo(() => report(events), [events])
  const last = rows.at(-1)
  const target = Number(new URLSearchParams(window.location.search).get('usage'))
  const [open, setOpen] = useState(target > 0)
  const [chosen, setChosen] = useState(target)
  const [order, setOrder] = useState('time')
  const [turn, setTurn] = useState(0)
  const scroller = useRef<HTMLButtonElement>(null)
  const selected = rows[chosen - 1] ?? last
  const inTurn = rows.filter((x) => x.turn === selected?.turn)
  const returned = new Set(
    events
      .filter((x) => x.displayEventStream && x.hookName === 'PostToolUse')
      .map((x) => x.payload.tool_use_id),
  )
  const prior = events.filter(
    (e) =>
      selected &&
      e.timestamp < selected.ts &&
      e.displayEventStream &&
      ([
        'UserPromptSubmit',
        'CodexInput',
        'CodexUpdate',
        'CodexReply',
        'PostCompact',
        'Stop',
        'PostToolUse',
        'PostToolUseFailure',
      ].includes(e.hookName) ||
        (e.hookName === 'PreToolUse' && !returned.has(e.payload.tool_use_id))),
  )
  useEffect(() => {
    if (open && selected)
      requestAnimationFrame(() => scroller.current?.scrollIntoView({ block: 'nearest' }))
  }, [open, selected?.n, order, turn])
  if (!last || !selected) return null
  const shown = rows
    .filter((r) => !turn || r.turn === turn)
    .sort((a, b) =>
      order === 'input' ? b.input - a.input : order === 'fresh' ? b.fresh - a.fresh : b.n - a.n,
    )
  const ratio = pct(last.cached, last.total)
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        setOpen(v)
        if (!v) setChosen(0)
      }}
    >
      <DialogTrigger
        className="underline underline-offset-2 text-foreground hover:opacity-80 tabular-nums"
        title="Inspect model requests and cache reuse"
      >
        {num(last.total)} input · {ratio} cached · {num(last.out)} output ↗
      </DialogTrigger>
      <DialogContent
        aria-describedby={undefined}
        className="w-[96vw] max-w-6xl max-h-[92vh] flex flex-col gap-3 p-4 sm:p-5 overflow-auto"
      >
        <div className="flex justify-between items-center">
          <DialogTitle>Codex token usage</DialogTitle>
          <DialogClose className={control}>Close</DialogClose>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <Readout label={'Session input · ' + rows.length + ' requests'} value={last.total} />
          <Readout label={'Cached · ' + ratio} value={last.cached} />
          <Readout label="Uncached input" value={last.total - last.cached} />
          <Readout label="Output" value={last.out} />
        </div>
        <div
          className="h-2 shrink-0 rounded-full bg-amber-500 overflow-hidden"
          title={'Cached input ' + ratio}
        >
          <div className="bg-teal-500 h-full" style={{ width: pct(last.cached, last.total) }} />
        </div>
        <p className="text-sm text-muted-foreground">
          Each request counts the context it reads, including previously cached conversation and
          tools. Cached tokens are part of input. Uncached input also includes context beyond what
          you typed.
        </p>
        {last.recorded > 0 && last.total !== last.recorded && (
          <p className="text-amber-600 text-xs" role="alert">
            Partial history. Codex reported {num(last.recorded)} cumulative input tokens.
          </p>
        )}
        <div className="grid md:grid-cols-[45%_1fr] gap-4 min-h-0">
          <div className="flex flex-col min-h-0">
            <div className="flex gap-2 flex-wrap mb-2">
              <select
                className={control + ' bg-background'}
                aria-label="Turn"
                value={turn}
                onChange={(ev) => {
                  const t = Number(ev.target.value)
                  setTurn(t)
                  setChosen(rows.findLast((r) => !t || r.turn === t)?.n ?? 0)
                }}
              >
                <option value={0}>All turns</option>
                {[...new Set(rows.map((r) => r.turn))].map((t) => (
                  <option key={t} value={t}>
                    Turn {t}
                  </option>
                ))}
              </select>
              <select
                className={control + ' bg-background'}
                aria-label="Request order"
                value={order}
                onChange={(ev) => setOrder(ev.target.value)}
              >
                <option value="time">Newest first</option>
                <option value="input">Largest input</option>
                <option value="fresh">Most uncached</option>
              </select>
            </div>
            <div className="grid grid-cols-[.6fr_1.4fr_1fr_1fr] p-2 text-xs text-muted-foreground text-right">
              <span className="text-left">#</span>
              <span>Time</span>
              <span>Input</span>
              <span>Uncached</span>
            </div>
            <div
              className="border rounded-md overflow-auto max-h-[29vh] md:max-h-[48vh]"
              aria-label="Model requests"
            >
              {shown.map((r) => (
                <button
                  key={r.id}
                  ref={r.id === selected.id ? scroller : null}
                  aria-pressed={r.id === selected.id}
                  className="w-full text-xs grid grid-cols-[.6fr_1.4fr_1fr_1fr] p-2 tabular-nums text-right border-b hover:bg-muted aria-pressed:bg-teal-500/20"
                  onClick={() => setChosen(r.n)}
                >
                  <span className="text-left">{r.n}</span>
                  <span>{clock(r.ts)}</span>
                  <span>{num(r.input)}</span>
                  <span>{num(r.fresh)}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="md:overflow-auto min-h-0 md:max-h-[56vh] pr-1" key={selected.n}>
            <Selected r={selected} />
            <details className="mt-3 border-t pt-3 text-sm">
              <summary className="cursor-pointer font-medium">
                Turn {selected.turn} · {inTurn.length} requests ·{' '}
                {num(inTurn.reduce((n, x) => n + x.input, 0))} input
              </summary>
              <p className="text-xs mt-2">
                Cached {num(inTurn.reduce((n, x) => n + x.cache, 0))} · Uncached{' '}
                {num(inTurn.reduce((n, x) => n + x.fresh, 0))} · Output{' '}
                {num(inTurn.reduce((n, x) => n + x.output, 0))}
              </p>
            </details>
            <details className="mt-3 border-t pt-3 text-sm">
              <summary className="cursor-pointer font-medium">
                Earlier visible history · {prior.length} events
              </summary>
              <p className={small}>
                This timeline can include events that were later summarized or dropped. It cannot
                show exactly which text was cached.
              </p>
              {prior
                .slice()
                .reverse()
                .map((e) => (
                  <a
                    key={e.id}
                    className="block text-xs truncate py-1.5 underline"
                    href={'?event=' + e.id + window.location.hash}
                  >
                    {clock(e.timestamp)} ·{' '}
                    {e.payload.flagged_fields
                      ? 'Flagged · '
                      : e.payload.masked_fields
                        ? 'Masked · '
                        : ''}
                    {e.toolName ?? e.label} · {e.summary.slice(0, 100)}
                  </a>
                ))}
            </details>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
