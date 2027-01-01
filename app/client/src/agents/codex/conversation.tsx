import { InferenceDetails, inferenceStatus } from './inference'
import { Meter } from './meter'
import { useEffect, useRef, useState } from 'react'
import { useUIStore } from '@/stores/ui-store'
import type { AgentClassRegistration, EnrichedEvent } from '../types'
import { AgentRegistry } from '../registry'

const providers: Record<string, string> = {
  'claude-code': 'Claude Code',
  'claude-local': 'Claude Local',
  'grok-agent-host': 'Grok',
  'grok-bot': 'Grok Bot',
  kilo: 'Kilo',
  copilot: 'Copilot',
  codex: 'Codex',
  'grok-build': 'Grok Build',
  ollama: 'Ollama',
  'model-plane': 'Model Plane',
  'github-actions': 'GitHub Actions',
  harness: 'Harness',
  hermes: 'Hermes',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  gemini: 'Gemini',
}
function nameOf(e: EnrichedEvent, fallback = 'Assistant') {
  const id = String(e.payload.source || '').replace(/^codex-local$/, 'codex')
  return providers[id] ?? fallback
}
function textOf(e: EnrichedEvent, fallback = 'Assistant') {
  const p = e.payload,
    h = e.hookName
  const question = h === 'CodexInput' || h === 'UserPromptSubmit' || h === 'pre_llm_call'
  const update = h === 'CodexUpdate' || h === 'AgentUpdate'
  const text = question
    ? (p.prompt ?? p.user_message)
    : (p.last_assistant_message ?? p.assistant_response ?? p.response_text)
  if (typeof text !== 'string' || !text.trim()) return null
  const provider = nameOf(e, fallback)
  return {
    text,
    provider,
    question,
    update,
    label: question ? 'You' : update ? 'Update' : provider,
  }
}
function usageOf(e: EnrichedEvent) {
  const u = e.payload.usage
  if (!u || typeof u !== 'object') return null
  const values = u as Record<string, unknown>
  const input = values.input_tokens ?? values.inputTokens ?? values.input
  const output = values.output_tokens ?? values.outputTokens ?? values.output
  return typeof input === 'number' && typeof output === 'number' ? { input, output } : null
}
function localBot(e: EnrichedEvent) {
  return e.payload.source === 'grok-bot' && e.payload.channel !== 'cloud'
}
function approval(e: EnrichedEvent) {
  if (!localBot(e) || !e.toolName) return null
  const input = e.payload.input
  const target =
    typeof input === 'string'
      ? input
      : String((input as Record<string, unknown> | undefined)?.target ?? '')
  const meta = e.payload.context as Record<string, unknown> | undefined
  return {
    target,
    id: String(meta?.approval_id ?? ''),
    title:
      e.toolName === 'run-command'
        ? 'Approved command'
        : e.toolName === 'read-file'
          ? 'Approved file path'
          : 'Approved target',
  }
}
function CloudLink() {
  const { data } = useRecentSessions(10000)
  const latest = data?.find((r) => r.agentClasses?.includes('grok-bot') && r.id.startsWith('bc-'))
  if (!latest) return null
  return (
    <a
      className="text-foreground underline underline-offset-2"
      href={'?conversation=1#/grok-bot/' + encodeURIComponent(latest.id)}
    >
      Open latest cloud conversation
    </a>
  )
}
function commandParts(e: EnrichedEvent, group: EnrichedEvent[]) {
  const related = group.filter(
    (x) => x.agentId === e.agentId && x.payload.tool_use_id === e.payload.tool_use_id,
  )
  const start =
    related.find(
      (x) => x.hookName === 'PreToolUse' && (x.payload.exec_script || x.payload.command_text),
    ) ??
    related.find((x) => x.hookName === 'PreToolUse') ??
    (e.hookName === 'PreToolUse' ? e : undefined)
  const end =
    related.find(
      (x) =>
        x.hookName.startsWith('PostToolUse') &&
        (x.payload.command_output || x.payload.command_stderr),
    ) ??
    related.find((x) => x.hookName.startsWith('PostToolUse')) ??
    (e.hookName.startsWith('PostToolUse') ? e : undefined)
  const input = start?.payload ?? e.payload,
    output = end?.payload ?? e.payload
  const command = String(input.command_text ?? input.exec_script ?? '')
  const stdout = String(output.command_output ?? '')
  const stderr = String(output.command_stderr ?? output.error ?? '')
  return {
    start,
    end,
    command,
    script: !!input.exec_script,
    cwd: String(input.command_cwd ?? e.cwd ?? ''),
    stdout,
    stderr,
    exit: typeof output.command_exit === 'number' ? output.command_exit : null,
  }
}
function CommandBlock({ title, text }: { title: string; text: string }) {
  if (!text) return null
  return (
    <section aria-label={title} className="min-w-0 space-y-1">
      <h4 className="text-xs font-semibold text-muted-foreground">{title}</h4>
      <pre
        className="select-text whitespace-pre-wrap rounded bg-muted/60 p-2 font-mono text-xs leading-relaxed max-h-80 overflow-auto"
        style={{ overflowWrap: 'anywhere' }}
      >
        {text}
      </pre>
    </section>
  )
}
function marked(events: EnrichedEvent[]) {
  return [
    ...new Set(
      events.flatMap((e) =>
        Array.isArray(e.payload.flagged_fields)
          ? e.payload.flagged_fields.map(String)
          : Array.isArray(e.payload.masked_fields)
            ? e.payload.masked_fields.map(String)
            : [],
      ),
    ),
  ]
}
function groupFor(e: EnrichedEvent, group: EnrichedEvent[]) {
  if (!e.payload.tool_use_id) return [e]
  return [
    e,
    ...group.filter(
      (x) =>
        x.id !== e.id && x.agentId === e.agentId && x.payload.tool_use_id === e.payload.tool_use_id,
    ),
  ]
}
function detailText(value: unknown) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2)
}
function MaskNote({ events }: { events: EnrichedEvent[] }) {
  const fields = marked(events)
  const visible = events.some((e) => e.payload.flagged_fields)
  const missing = events.flatMap((e) =>
    Array.isArray(e.payload.unavailable_fields) ? e.payload.unavailable_fields : [],
  )
  const reasons = [
    ...new Set(
      events.flatMap((e) => (Array.isArray(e.payload.flag_reasons) ? e.payload.flag_reasons : [])),
    ),
  ]
  if (!fields.length) return null
  return (
    <div
      role="note"
      className="mx-3 my-2 rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300"
    >
      <strong>{visible ? 'Flagged' : 'Masked'}</strong> ·{' '}
      {fields.map((x) => x.replaceAll('_', ' ')).join(', ')}
      {reasons.length > 0 && <div>{reasons.join(', ')}</div>}
      {missing.length > 0 && <div>Original unavailable · {missing.join(', ')}</div>}
    </div>
  )
}
function MoreDetails({ events }: { events: EnrichedEvent[] }) {
  const [open, setOpen] = useState(false)
  return (
    <details className="mx-3 my-2 text-xs" onToggle={(ev) => setOpen(ev.currentTarget.open)}>
      <summary className="cursor-pointer text-muted-foreground">Event details</summary>
      {open &&
        events.map((x) => (
          <CommandBlock
            key={x.id}
            title={x.hookName}
            text={detailText({
              eventId: x.id,
              agentId: x.agentId,
              timestamp: new Date(x.timestamp).toISOString(),
              ...x.payload,
            })}
          />
        ))}
    </details>
  )
}
function withConversation(base: AgentClassRegistration): AgentClassRegistration {
  const Detail = base.EventDetail,
    Summary = base.RowSummary
  const displayName = providers[base.agentClass] || base.displayName
  return {
    ...base,
    displayName: AgentRegistry.has(base.agentClass) ? base.displayName : displayName,
    processEvent(raw, ctx) {
      const result = base.processEvent(raw, ctx),
        e = result.event
      e.cwd = raw.cwd ?? undefined
      const post = textOf(e, displayName)
      if (localBot(e) && e.hookName === 'SessionStart') {
        e.summary = 'Local approval and connection feed. Open a cloud session for the conversation.'
        e.payload = { ...e.payload, message: e.summary }
      }
      if (e.hookName === 'Inference') {
        const { failed, summary, details } = inferenceStatus(e)
        e.label = failed ? 'Failed' : 'Inference'
        if (failed) e.status = 'failed'
        e.summary = summary
        e.searchText +=
          ' ' +
          [summary, e.payload.prompt, e.payload.result, e.payload.error]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
        e.filters.primary.push(details.client ? String(details.client) : 'Access log')
      } else if (post) {
        e.label = post.label
        e.labelTooltip = post.question
          ? 'Your prompt'
          : post.provider + (post.update ? ' update' : ' response')
        e.iconId = post.question ? 'UserPromptSubmit' : 'ElicitationResult'
        e.summary = post.text.replace(/\s+/g, ' ').trim()
        e.searchText = (post.label + ' ' + post.text).toLowerCase()
        e.filters.primary = [
          ...new Set([...e.filters.primary, post.update ? 'Updates' : 'Conversation']),
        ]
      } else if (e.hookName === 'AgentUsage' || e.hookName === 'CodexRequest') {
        const u = usageOf(e)
        if (
          e.hookName === 'AgentUsage' &&
          e.payload.source === 'codex' &&
          ctx
            .getAgentEvents(e.agentId)
            .some(
              (x) =>
                (x.hookName === 'AgentUsage' || x.hookName === 'CodexRequest') &&
                x.timestamp === e.timestamp &&
                x.payload.source === 'codex',
            )
        ) {
          e.displayEventStream = false
          e.displayTimeline = false
        }
        e.label = 'Usage'
        e.iconId = 'PostCompact'
        const cached = (e.payload.usage as Record<string, unknown>)?.cache_read_tokens
        e.summary = [
          e.payload.model,
          u && u.input.toLocaleString() + ' in · ' + u.output.toLocaleString() + ' out',
          typeof cached === 'number' && cached.toLocaleString() + ' cached',
        ]
          .filter(Boolean)
          .join(' · ')
        e.filters.primary.push('Usage')
      } else if (e.toolName) {
        const fail = e.hookName === 'PostToolUseFailure'
        const before = e.hookName === 'PreToolUse'
        const approved = approval(e)
        e.label = approved ? 'Approved' : before ? 'Started' : fail ? 'Failed' : 'Returned'
        if (fail) e.status = 'failed'
        e.iconId = 'ToolDefault'
        const group = e.groupId ? ctx.getGroupedEvents(e.groupId) : []
        // Codex can replay the same call at another byte offset after compaction.
        if (
          e.payload.source === 'codex-local' &&
          group.some(
            (x) =>
              x.agentId === e.agentId && x.hookName === e.hookName && x.timestamp === e.timestamp,
          )
        ) {
          e.displayEventStream = false
          e.displayTimeline = false
        }
        const parts = commandParts(e, group)
        const preview = String(
          approved?.target ?? e.payload.command_text ?? e.payload.exec_script ?? parts.command,
        )
          .trim()
          .replace(/\s+/g, ' ')
          .slice(0, 220)
        const callId = String(e.payload.tool_use_id ?? '').toLowerCase()
        e.searchText += ' ' + callId.replace(/\s+/g, ' ') + ' ' + preview.toLowerCase()
        if (/[\r\n]/.test(callId)) e.searchText += ' ' + callId.replace(/[\r\n]/g, '')
        e.summary =
          e.toolName +
          (preview ? ' · ' + preview : '') +
          (typeof e.payload.duration_ms === 'number' ? ' · ' + e.payload.duration_ms + ' ms' : '')
      }
      const peers = groupFor(e, e.groupId ? ctx.getGroupedEvents(e.groupId) : [])
      if (marked(peers).length) {
        const label = peers.some((p) => p.payload.flagged_fields) ? 'Flagged' : 'Masked'
        for (const peer of peers) {
          const filters = {
            ...peer.filters,
            primary: [...new Set([...peer.filters.primary, label])],
          }
          if (peer === e) e.filters = filters
          else ctx.updateEvent(peer.id, { filters })
        }
        e.searchText += ' ' + label.toLowerCase()
      }
      return result
    },
    RowSummary(props) {
      const e = props.event
      const masked = e.filters.primary.find((f) => f === 'Flagged' || f === 'Masked')
      return (
        <>
          {masked && (
            <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-xs font-medium text-amber-800 dark:text-amber-300">
              {masked}
            </span>
          )}
          {!textOf(e, displayName) &&
          !e.toolName &&
          e.hookName !== 'AgentUsage' &&
          e.hookName !== 'CodexRequest' ? (
            <Summary {...props} />
          ) : (
            <span className="text-sm truncate flex-1 text-foreground">{e.summary}</span>
          )}
        </>
      )
    },
    EventDetail(props) {
      const e = props.event
      const post = textOf(e, displayName)
      const related = groupFor(e, e.groupId ? props.dataApi.getGroupedEvents(e.groupId) : [])
      const note = <MaskNote events={related} />
      const more = <MoreDetails events={related} />
      const model = String(e.payload.model || '')
      if (e.hookName === 'Inference')
        return (
          <>
            {note}
            <InferenceDetails event={e} />
            {more}
          </>
        )
      if (post) {
        const title = post.question
          ? 'Your prompt'
          : post.provider + (post.update ? ' update' : ' response')
        return (
          <article aria-label={title} className="px-3 py-2">
            {note}
            <div className="text-xs font-semibold text-muted-foreground mb-2">
              {title}
              {model ? ' · ' + model : ''}
            </div>
            <div
              className="text-sm leading-relaxed whitespace-pre-wrap select-text"
              style={{ overflowWrap: 'anywhere' }}
            >
              {post.text}
            </div>
            {more}
          </article>
        )
      }
      const approved = approval(e)
      if (approved)
        return (
          <div className="min-w-0 w-full space-y-2 px-3 pb-3">
            {note}
            <CommandBlock title={approved.title} text={approved.target || 'Target unavailable'} />
            <p className="text-xs text-muted-foreground">
              Local approval only. The bridge recorded no execution result.
            </p>
            {approved.id && (
              <p className="break-all text-xs text-muted-foreground">Approval ID · {approved.id}</p>
            )}
            {more}
          </div>
        )
      if (e.toolName || e.hookName === 'AgentUsage' || e.hookName === 'CodexRequest') {
        const events = e.groupId ? props.dataApi.getGroupedEvents(e.groupId) : [e]
        const { start, end, command, script, cwd, stdout, stderr, exit } = commandParts(e, events)
        const hasInput = related.some((x) => x.payload.input != null)
        const hasResult = related.some((x) => x.payload.result != null)
        const missing = e.toolName && !command && !hasInput && !hasResult && !stdout && !stderr
        const ms =
          end?.payload.duration_ms ?? (start && end ? end.timestamp - start.timestamp : null)
        const u = usageOf(e)
        const cache = (e.payload.usage as Record<string, unknown>)?.cache_read_tokens
        const items = [
          ['Provider', nameOf(e, displayName)],
          ['Model', model],
          ['Tool', e.toolName],
          [
            'Result',
            end
              ? end.hookName === 'PostToolUseFailure'
                ? 'Failed'
                : 'Returned'
              : start
                ? 'Started'
                : null,
          ],
          ['Exit code', exit === null ? null : String(exit)],
          ['Working directory', cwd],
          ['Duration', typeof ms === 'number' ? ms.toLocaleString() + ' ms' : null],
          ['Input tokens', u?.input.toLocaleString()],
          ['Accounting', u ? String(e.payload.token_accounting_kind ?? 'unknown') : null],
          ['Cached input', typeof cache === 'number' ? cache.toLocaleString() : null],
          [
            'Uncached input',
            typeof cache === 'number' && u ? (u.input - cache).toLocaleString() : null,
          ],
          ['Output tokens', u?.output.toLocaleString()],
          ['Call ID', String(e.payload.tool_use_id || '')],
        ]
        return (
          <div className="min-w-0 w-full space-y-2 px-3 pb-3">
            {note}
            {missing && (
              <p className="text-xs text-muted-foreground" role="status">
                {end
                  ? 'Tool input and result text are unavailable in this record.'
                  : 'No tool arguments were recorded.'}
              </p>
            )}
            <CommandBlock
              title="Tool input"
              text={detailText(related.find((x) => x.payload.input != null)?.payload.input)}
            />
            <CommandBlock title={script ? 'Exec script' : 'Command'} text={command} />
            <CommandBlock title="Output" text={stdout} />
            <CommandBlock title="Standard error" text={stderr} />
            <CommandBlock
              title="Tool result"
              text={detailText(related.find((x) => x.payload.result != null)?.payload.result)}
            />
            {!missing && !command && end && !hasResult && !stdout && !stderr && (
              <p className="text-xs text-muted-foreground">No result text was supplied.</p>
            )}
            {command && !stdout && !stderr && !end?.payload.result && (
              <p className="text-xs text-muted-foreground">
                {end ? 'No output was recorded.' : 'Waiting for a result…'}
              </p>
            )}
            <dl
              className="grid gap-x-4 gap-y-1 py-2 px-3 text-sm"
              style={{ gridTemplateColumns: 'max-content 1fr' }}
            >
              {items
                .filter(([, value]) => value)
                .map(([key, value]) => (
                  <div key={key} className="contents">
                    <dt className="text-muted-foreground">{key}</dt>
                    <dd className="break-all select-text">{value}</dd>
                  </div>
                ))}
            </dl>
            {e.hookName === 'CodexRequest' && (
              <a
                className="text-sm underline"
                href={
                  '?usage=' +
                  (props.dataApi
                    .getAgentEvents(e.agentId)
                    .filter((x) => x.hookName === 'CodexRequest')
                    .sort((a, b) => a.timestamp - b.timestamp)
                    .findIndex((x) => x.id === e.id) +
                    1) +
                  window.location.hash
                }
              >
                Inspect request inputs
              </a>
            )}
            {more}
          </div>
        )
      }
      return (
        <>
          {note}
          <Detail {...props} />
          {more}
        </>
      )
    },
  }
}
export function registerProviders() {
  const generic = AgentRegistry.get('codex')
  for (const id of Object.keys(providers)) {
    const base = AgentRegistry.has(id) ? AgentRegistry.get(id) : { ...generic, agentClass: id }
    AgentRegistry.register(withConversation(base))
  }
  AgentRegistry.registerDefault(withConversation(AgentRegistry.get(null)))
}

export function ProviderSummary({
  events,
  allEvents,
}: {
  events: readonly EnrichedEvent[]
  allEvents: readonly EnrichedEvent[]
}) {
  if (!events.length) return null
  const name = nameOf(events[0], '')
  if (!name) return null
  if (events[0].payload.source === 'ollama') {
    let requests = 0,
      failures = 0,
      measured = 0,
      input = 0,
      output = 0
    for (const e of events) {
      if (e.hookName !== 'Inference') continue
      requests++
      if (inferenceStatus(e).failed) failures++
      const usage = usageOf(e)
      if (usage) {
        measured++
        input += usage.input
        output += usage.output
      }
    }
    return (
      <div
        data-provider="Ollama"
        className="flex flex-wrap gap-x-3 text-xs text-muted-foreground py-1"
      >
        <strong className="text-foreground">Ollama</strong>
        <span>{requests.toLocaleString()} requests</span>
        <span>{failures.toLocaleString()} failed</span>
        <span>{measured.toLocaleString()} with token counts</span>
        {measured > 0 && (
          <span>
            {input.toLocaleString()} input · {output.toLocaleString()} output tokens
          </span>
        )}
      </div>
    )
  }
  const local = localBot(events[0])
  const flag = events.some((e) => e.payload.flagged_fields) ? 'Flagged' : 'Masked'
  const masked = events.filter((e) => e.filters.primary.includes(flag)).length
  let prompts = 0,
    replies = 0,
    tools = 0,
    model = '',
    input = 0,
    output = 0,
    samples = 0
  for (const e of events) {
    const post = textOf(e)
    if (post && !post.update) {
      if (post.question) prompts++
      else replies++
    }
    if (e.hookName === 'PreToolUse' || (local && e.hookName === 'PostToolUse')) tools++
    const u = e.hookName === 'AgentUsage' || e.hookName === 'CodexRequest' ? usageOf(e) : null
    if (u) {
      input += u.input
      output += u.output
      samples++
    }
    if (typeof e.payload.model === 'string') model = e.payload.model
  }
  return (
    <div
      className="flex items-center gap-x-3 gap-y-1 flex-wrap text-xs text-muted-foreground py-1"
      data-provider={name}
    >
      <strong className="text-foreground">{name}</strong>
      {model && <span>{model}</span>}
      {local ? (
        <>
          <span>Local approvals and connection events</span>
          <CloudLink />
        </>
      ) : (
        <>
          <span>
            {prompts.toLocaleString()} {prompts === 1 ? 'prompt' : 'prompts'}
          </span>
          <span>
            {replies
              ? replies.toLocaleString() + (replies === 1 ? ' reply' : ' replies')
              : 'No reply recorded'}
          </span>
        </>
      )}
      <span>
        {tools.toLocaleString()} {local ? 'approvals' : tools === 1 ? 'tool call' : 'tool calls'}
      </span>
      {masked > 0 && (
        <span className="font-medium text-amber-800 dark:text-amber-300">
          {masked.toLocaleString()} {flag.toLowerCase()} rows
        </span>
      )}
      {events.some((e) => e.hookName === 'CodexRequest') ? (
        <Meter key={events[0].agentId} events={allEvents} />
      ) : (
        samples > 0 && (
          <span title="Sum of reported usage events in this view">
            {input.toLocaleString()} input · {output.toLocaleString()} output tokens
          </span>
        )
      )}
    </div>
  )
}
// Follow a direct link once. After that the reader owns filters and expansion.
export function useConversationLink(events: readonly EnrichedEvent[]) {
  const pending = useRef('')
  const selected = useUIStore((s) => s.selectedSessionId)
  useEffect(() => {
    if (
      !selected ||
      selected === pending.current ||
      !events.some((e) => e.payload.session_id === selected)
    )
      return
    const params = new URLSearchParams(window.location.search)
    const eventId = Number(params.get('event'))
    if (eventId > 0) {
      const target = events.find((e) => e.id === eventId && e.payload.session_id === selected)
      if (!target) return
      const focus = target.displayEventStream
        ? target
        : events.find(
            (e) =>
              e.displayEventStream &&
              e.agentId === target.agentId &&
              e.groupId &&
              e.groupId === target.groupId,
          )
      if (!focus) return
      pending.current = selected
      useUIStore.setState({
        activePrimaryFilters: [],
        activeSecondaryFilters: [],
        searchQuery: '',
        expandedEventIds: new Set([focus.id]),
        scrollToEventId: focus.id,
        autoFollow: false,
      })
      return
    }
    if (params.get('conversation') !== '1') return
    const messages = events.filter((e) => e.filters.primary.includes('Conversation'))
    if (!messages.length) return
    pending.current = selected
    const reply = messages.findLastIndex((e) => e.label !== 'You')
    const focus = reply < 0 ? messages.at(-1) : messages[reply]
    if (!focus) return
    const prompt = messages.slice(0, reply + 1).findLast((e) => e.label === 'You')
    const expanded = new Set([focus.id])
    if (prompt) expanded.add(prompt.id)
    useUIStore.setState({
      activePrimaryFilters: ['Conversation'],
      activeSecondaryFilters: [],
      expandedEventIds: expanded,
      scrollToEventId: prompt?.id ?? focus.id,
    })
  }, [events, selected])
}

import { useRecentSessions } from '@/hooks/use-recent-sessions'
export function ProviderList() {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000)
    return () => clearInterval(timer)
  }, [])
  const { data: sessions, isLoading } = useRecentSessions(10000)
  const selected = useUIStore((s) => s.selectedSessionId)
  if (isLoading) return <div className="text-xs px-2 py-4">Loading sessions…</div>
  const groups = new Map<string, NonNullable<typeof sessions>>()
  for (const s of sessions ?? []) {
    for (const id of new Set(s.agentClasses?.length ? s.agentClasses : ['unknown'])) {
      if (!groups.has(id)) groups.set(id, [])
      groups.get(id)?.push(s)
    }
  }
  const entries = [...groups.entries()].sort(([a], [b]) =>
    (providers[a] || a).localeCompare(providers[b] || b),
  )
  return (
    <nav aria-label="Sessions by provider" className="space-y-1 py-1">
      {entries.map(([id, rows]) => (
        <details key={id} open={rows.some((r) => r.id === selected)} data-source={id}>
          <summary className="text-sm px-2 py-1.5 cursor-pointer rounded hover:bg-accent/60">
            {providers[id] || id}
            <span className="float-right text-xs text-muted-foreground tabular-nums">
              {rows.length}
            </span>
            <LastSeen now={now} at={Math.max(...rows.map((r) => r.lastActivity || r.startedAt))} />
          </summary>
          <div className="max-h-60 overflow-y-auto">
            {rows.map((r) => (
              <a
                key={r.id}
                className={
                  'block px-3 py-1.5 rounded hover:bg-accent/60 ' +
                  (r.id === selected ? 'bg-accent' : '')
                }
                aria-current={r.id === selected ? 'page' : undefined}
                href={
                  '?conversation=1#/' +
                  encodeURIComponent(r.projectSlug || '_') +
                  '/' +
                  encodeURIComponent(r.id)
                }
              >
                <div className="text-xs truncate">
                  {id === 'grok-bot'
                    ? r.id.startsWith('bc-')
                      ? 'Cloud conversation'
                      : 'Local approvals'
                    : r.projectName || r.projectSlug || 'Unassigned'}{' '}
                  · {r.id.slice(-8)}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {new Date(r.lastActivity || r.startedAt).toLocaleString([], {
                    month: 'short',
                    day: 'numeric',
                    hour: 'numeric',
                    minute: '2-digit',
                  })}{' '}
                  · {r.eventCount} events
                </div>
              </a>
            ))}
          </div>
        </details>
      ))}
    </nav>
  )
}

function LastSeen({ now, at }: { now: number; at: number }) {
  const stale = now - at > 86400000
  return (
    <span
      className={
        'block text-[11px] ' +
        (stale ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground')
      }
      title="Stale after 24 hours without an event"
    >
      {stale ? 'Stale · ' : ''}Last seen{' '}
      {new Date(at).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })}
    </span>
  )
}
