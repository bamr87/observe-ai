import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiFetch } from '@/lib/tenant'
import type { EnrichedEvent } from '../types'

export function inferenceStatus(e: Pick<EnrichedEvent, 'payload'>) {
  const details = (e.payload.context || {}) as Record<string, unknown>
  const failed = !!e.payload.error || Number(details.status) >= 400
  const usage = e.payload.usage as Record<string, unknown> | undefined
  const summary = [
    e.payload.model,
    details.client,
    e.payload.message,
    typeof usage?.input_tokens === 'number' && usage.input_tokens.toLocaleString() + ' in',
    typeof usage?.output_tokens === 'number' && usage.output_tokens.toLocaleString() + ' out',
  ]
    .filter(Boolean)
    .join(' · ')
  return { details, failed, usage, summary }
}

function PhoenixSpan({ id }: { id: string }) {
  const [open, setOpen] = useState(false)
  const query = useQuery({
    queryKey: ['inference-trace', id],
    enabled: open,
    retry: false,
    queryFn: async () => {
      const response = await apiFetch('/telemetry/traces?trace_id=' + id)
      if (!response.ok) throw Error('Trace unavailable')
      const data = await response.json()
      return data.spans?.find((s: { trace_id: string }) => s.trace_id === id) ?? null
    },
  })
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)} className="text-xs">
      <summary className="cursor-pointer text-muted-foreground">Phoenix trace · {id}</summary>
      {open &&
        (query.isFetching ? (
          'Loading…'
        ) : query.data ? (
          <pre className="select-text whitespace-pre-wrap break-all">
            {JSON.stringify(query.data, null, 2)}
          </pre>
        ) : (
          <button className="underline" onClick={() => void query.refetch()}>
            Trace unavailable · Retry
          </button>
        ))}
    </details>
  )
}

export function InferenceDetails({ event: e }: { event: Pick<EnrichedEvent, 'payload'> }) {
  const { details: d, usage } = inferenceStatus(e)
  const fields = [
    ['Model', e.payload.model],
    ['Client', d.client],
    ['Endpoint', d.path],
    ['HTTP status', d.status || 'No response'],
    ['Duration', d.latency],
    ['Input tokens', usage?.input_tokens],
    ['Output tokens', usage?.output_tokens],
    ['Output tokens/s', d.tokens_per_second],
    ['Accounting', e.payload.token_accounting_kind],
    ['Load (ms)', d.load_duration_ms],
    ['Prompt evaluation (ms)', d.prompt_eval_duration_ms],
    ['Generation (ms)', d.eval_duration_ms],
    [
      'Source event IDs',
      Array.isArray(d.event_ids) && d.event_ids.length ? d.event_ids.join(', ') : null,
    ],
  ]
  return (
    <section aria-label="Ollama request" className="space-y-3 px-4 py-3 text-sm">
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
        {fields.map(([k, v]) =>
          v == null ? null : (
            <div key={String(k)} className="contents">
              <dt className="text-muted-foreground">{String(k)}</dt>
              <dd className="break-all select-text">{String(v)}</dd>
            </div>
          ),
        )}
      </dl>
      {!d.client && (
        <p className="text-muted-foreground">
          Access log only. Ollama did not log the model, text or token counts.
        </p>
      )}
      {d.truncated === true && <p>Partial capture. Text exceeded the field or inspection limit.</p>}
      {['prompt', 'result', 'error'].map(
        (k, i) =>
          typeof e.payload[k] === 'string' && (
            <div key={k}>
              <h4 className="mb-1 text-xs text-muted-foreground">
                {['Prompt', 'Response', 'Error'][i]}
              </h4>
              <pre className="whitespace-pre-wrap break-words select-text rounded bg-muted/60 p-2 max-h-80 overflow-auto text-xs">
                {String(e.payload[k])}
              </pre>
            </div>
          ),
      )}
      {typeof d.trace_id === 'string' && /^[0-9a-f]{32}$/.test(d.trace_id) && (
        <PhoenixSpan id={d.trace_id} />
      )}
    </section>
  )
}
