import type { EventEnvelope } from './types'

type Fields = Record<string, unknown>
const record = (v: unknown): Fields =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Fields) : {}
const count = (...args: unknown[]) =>
  args.find((v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)
const text = (...args: unknown[]) =>
  args.find(
    (v): v is string => typeof v === 'string' && !!v.trim() && v !== 'Tool reported failure',
  )

// Canonical input includes cache reads and writes. Preserve original counters
// for request inspection. Never interpret missing cache data as a cache miss.
export function usageOf(source: string, p: Fields) {
  const u = record(p.usage)
  const cache = record(u.cache)
  const read = count(
    u.cache_read_tokens,
    u.cache_read_input_tokens,
    u.cached_input_tokens,
    u.cacheReadTokens,
    cache.read,
  )
  const write = count(
    u.cache_write_tokens,
    u.cache_creation_input_tokens,
    u.cache_write_input_tokens,
    cache.write,
  )
  const raw = count(u.input_tokens, u.inputTokens, u.input)
  const separate = source.startsWith('claude') || source === 'kilo' || source === 'opencode'
  const input =
    raw == null ? null : raw + (separate && u.schema_version !== 1 ? (read ?? 0) + (write ?? 0) : 0)
  const output = count(u.output_tokens, u.outputTokens, u.output) ?? null
  const total =
    count(u.total_tokens, u.totalTokens, u.total) ??
    (input != null && output != null ? input + output : null)
  const kind = text(u.token_accounting_kind, p.token_accounting_kind) ?? 'unknown'
  return {
    ...u,
    schema_version: 1,
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: read ?? null,
    cache_write_tokens: write ?? null,
    total_tokens: total,
    provider: text(p.provider, u.provider) ?? source,
    model: text(p.model, u.model, record(p.context).model) ?? null,
    token_accounting_kind: ['api-list-estimate', 'local-gpu', 'billed-actual'].includes(kind)
      ? kind
      : 'unknown',
  }
}

export function normalize(e: EventEnvelope) {
  const p = e.payload
  if (
    e.hookName === 'AgentUsage' ||
    e.hookName === 'CodexRequest' ||
    (e.hookName === 'Inference' && p.usage)
  ) {
    const usage = usageOf(e.agentClass, p)
    p.usage = usage
    p.token_accounting_kind = usage.token_accounting_kind
  }
  // A complete Codex process envelope has one unambiguous exit status.
  // Do not scan arbitrary output or a script containing several results.
  if (
    e.hookName === 'PostToolUse' &&
    e.agentClass === 'codex' &&
    typeof p.command_output === 'string' &&
    p.command_output.trimStart().startsWith('{')
  ) {
    try {
      const result = JSON.parse(p.command_output)
      if (
        typeof result.chunk_id === 'string' &&
        typeof result.wall_time_seconds === 'number' &&
        Number.isInteger(result.exit_code) &&
        typeof result.output === 'string'
      ) {
        p.command_exit = result.exit_code
        if (result.exit_code !== 0) p.error = result.output
      }
    } catch {
      /* ordinary text beginning with a brace */
    }
  }
  if (
    e.hookName === 'PostToolUse' &&
    e.agentClass === 'codex' &&
    typeof p.command_exit === 'number' &&
    p.command_exit !== 0
  ) {
    e.hookName = 'PostToolUseFailure'
    p.hook_event_name = e.hookName
    p.message = 'Failed · ' + (text(p.tool_name) ?? 'command')
  }
  if (e.hookName === 'PostToolUseFailure') {
    const ctx = record(p.context),
      result = record(p.result),
      response = record(p.tool_response)
    const reason = text(
      p.error,
      record(p.error).message,
      p.command_stderr,
      p.stderr,
      ctx.error,
      ctx.errorDetails,
      result.stderr,
      result.error,
      result.message,
      response.stderr,
      response.error,
      p.result,
      p.command_output,
    )
    if (reason) p.error = reason.trim().slice(0, 1600)
    else if (typeof p.command_exit === 'number')
      p.error = 'Process exited with code ' + p.command_exit
  }
  return e
}
