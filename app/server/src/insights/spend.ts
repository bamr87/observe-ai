// Tokens, cost and time out of a session's transcript.
//
// What cannot be read or priced is null and never 0: a missing transcript is not
// a free session.

import type { ContentMode } from '../platform/settings'
import { redactText } from '../platform/redact'
import type { TranscriptStatsV2 } from '../transcript-parser'
import { line, round, TITLE_CLIP, withoutEditor } from './text'
import { iso } from './when'

export const COST_LABEL = 'API-equivalent (estimate)'
/** Per-prompt rows in one answer. The newest are kept. */
const MAX_PROMPTS = 100
const MAX_FANOUT = 8
const SEVERAL = 'several models'
/** Far more than is shown, so that a masked value is never cut in half first. */
const REDACT_CHARS = 4000

const usd = (cents: number | null | undefined) =>
  typeof cents === 'number' ? round(cents / 100, 4) : null
const seconds = (ms: number | null | undefined) =>
  typeof ms === 'number' ? Math.round(ms / 1000) : null

/** What one prompt or one subagent took. */
export interface Spend {
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
  cache_write_tokens: number | null
  cost_usd: number | null
  duration_s: number | null
  tool_calls: number | null
}
export const NOTHING_KNOWN: Spend = {
  input_tokens: null,
  output_tokens: null,
  cache_read_tokens: null,
  cache_write_tokens: null,
  cost_usd: null,
  duration_s: null,
  tool_calls: null,
}

type Row = TranscriptStatsV2['prompts'][number] | TranscriptStatsV2['subagents'][number]
const spendOf = (row: Row): Spend => ({
  input_tokens: row.inputTokens,
  output_tokens: row.outputTokens,
  cache_read_tokens: row.cacheReadTokens,
  cache_write_tokens: row.cacheCreate5mTokens + row.cacheCreate1hTokens,
  cost_usd: usd(row.costCents),
  duration_s: seconds(row.durationMs),
  tool_calls: row.toolCount,
})

export interface Prompt {
  id: string
  at: number
  text: string
  cents: number | null
  models: string[]
  spend: Spend
}
export interface TranscriptAgent {
  agentId: string
  toolUseId: string | null
  type: string
  description: string
  model: string
  /** False when no model call was read: its zeros are not a measurement. */
  read: boolean
  spend: Spend
}
export interface ModelSpend {
  model: string
  calls: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cost_usd: number | null
}
export interface Totals {
  usage_available: true
  token_accounting_kind: 'api-list-estimate' | 'unknown'
  /** Cache reads and writes included. */
  input_tokens: number
  output_tokens: number
  total_tokens: number
  cache_hit_rate: number
  cost_usd: number | null
  duration_s: number | null
  tool_calls: number
  user_prompts: number
  models: ModelSpend[]
  cost_label: string
}

/** What is kept of a transcript: figures, and the clipped, masked start of each prompt. */
export interface Digest {
  totals: Totals
  prompts: Prompt[]
  subagents: TranscriptAgent[]
}
/** Why a transcript could not be read. */
export interface Unread {
  reason: string
}
export type Transcript = Digest | Unread
export const isRead = (t: Transcript): t is Digest => 'totals' in t

export function digestOf(stats: TranscriptStatsV2, content: ContentMode): Digest {
  // A transcript comes from the agent's own disk, so it was not masked at ingest.
  const show = (text: string | null | undefined, max?: number): string => {
    if (!text || content === 'metadata') return ''
    const start = text.slice(0, REDACT_CHARS)
    return line(content === 'full' ? start : redactText(start, () => {}), max)
  }
  const { summary } = stats
  return {
    totals: {
      usage_available: true,
      token_accounting_kind: summary.costTotalCents == null ? 'unknown' : 'api-list-estimate',
      input_tokens: summary.inputTotal,
      output_tokens: summary.outputTotal,
      total_tokens: summary.inputTotal + summary.outputTotal,
      cache_hit_rate: summary.cacheHitRate,
      cost_usd: usd(summary.costTotalCents),
      duration_s: seconds(summary.durationMs),
      tool_calls: summary.toolCalls,
      user_prompts: summary.userPrompts,
      models: stats.byModel.map((m) => ({
        model: m.model,
        calls: m.calls,
        input_tokens: m.inputTokens,
        output_tokens: m.outputTokens,
        cache_read_tokens: m.cacheReadTokens,
        cost_usd: usd(m.costCents),
      })),
      cost_label: COST_LABEL,
    },
    prompts: stats.prompts.map((p) => ({
      id: p.promptId,
      at: p.timestamp,
      text: show(withoutEditor(p.text), TITLE_CLIP),
      cents: p.costCents,
      models: p.models,
      spend: spendOf(p),
    })),
    subagents: stats.subagents.map((s) => ({
      agentId: s.agentId,
      toolUseId: s.toolUseId,
      type: line(s.agentType),
      description: show(s.description),
      model: s.model,
      read: s.requests > 0,
      spend: s.requests > 0 ? spendOf(s) : NOTHING_KNOWN,
    })),
  }
}

export const totalsOf = (t: Transcript) =>
  isRead(t)
    ? t.totals
    : {
        usage_available: false as const,
        token_accounting_kind: 'unknown' as const,
        reason: t.reason,
        input_tokens: null,
        output_tokens: null,
        total_tokens: null,
        cost_usd: null,
      }

/** The model that cost the most in this session. */
export function mainModel(t: Transcript): string {
  if (!isRead(t)) return ''
  let best: ModelSpend | undefined
  for (const m of t.totals.models) {
    const more = (m.cost_usd ?? 0) - (best?.cost_usd ?? 0)
    if (!best || more > 0 || (more === 0 && m.output_tokens > best.output_tokens)) best = m
  }
  return best?.model ?? ''
}

/** What each prompt spent, its subagents' tokens and cost included, oldest first. */
export const promptCosts = (t: Transcript, text: boolean) =>
  isRead(t)
    ? {
        prompts_omitted: Math.max(0, t.prompts.length - MAX_PROMPTS),
        prompts: t.prompts.slice(-MAX_PROMPTS).map((p) => ({
          prompt_id: p.id,
          time: iso(p.at),
          text: text ? p.text : '',
          ...p.spend,
          models: p.models,
        })),
      }
    : { prompts: null }

export interface Delegation {
  subagents: number | null
  cost_usd: number | null
  share_of_cost: number | null
}

/** The part of a session's cost that its subagents took. */
export function delegationOf(t: Transcript): Delegation {
  if (!isRead(t)) return { subagents: null, cost_usd: null, share_of_cost: null }
  const costs = t.subagents.map((s) => s.spend.cost_usd)
  const cost = costs.includes(null)
    ? null
    : round(
        costs.reduce<number>((a, b) => a + b!, 0),
        4,
      )
  const whole = t.totals.cost_usd
  return {
    subagents: costs.length,
    cost_usd: cost,
    share_of_cost: cost !== null && whole ? round(cost / whole, 3) : null,
  }
}

/** The model a prompt ran on. One that ran on several is not split: it has one cost. */
export const promptModel = ({ models }: Pick<Prompt, 'models'>): string =>
  models.length === 1 ? models[0] : models.length ? SEVERAL : '(none)'

/** What prompts cost, by the day they were asked on in the configured time zone. */
export class Days {
  private days = new Map<
    string,
    { prompts: number; unpriced: number; cost: number; groups: Map<string, number> }
  >()

  add(prompts: Prompt[], since: number, group: (prompt: Prompt) => string): void {
    for (const p of prompts) {
      const day = p.at >= since ? iso(p.at)?.slice(0, 10) : undefined
      if (!day) continue
      let d = this.days.get(day)
      if (!d) this.days.set(day, (d = { prompts: 0, unpriced: 0, cost: 0, groups: new Map() }))
      d.prompts++
      if (p.cents === null) {
        d.unpriced++
        continue
      }
      d.cost += p.cents / 100
      const key = group(p)
      d.groups.set(key, (d.groups.get(key) ?? 0) + p.cents / 100)
    }
  }

  /** Oldest first. A day without prompts is left out. */
  rows() {
    return [...this.days]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([day, d]) => ({
        day,
        prompts: d.prompts,
        unpriced_prompts: d.unpriced,
        cost_usd: round(d.cost, 2),
        groups: Object.fromEntries(
          [...d.groups].sort((a, b) => b[1] - a[1]).map(([key, cost]) => [key, round(cost, 2)]),
        ),
      }))
  }
}

export interface Handed {
  subagents: number
  cost_usd: number | null
}

/** How much the sessions of a window handed to subagents, and the ones that spent most on it. */
export function fanout<T extends Handed>(rows: T[], totalCost: number) {
  const known = rows.filter((r) => r.cost_usd !== null)
  const cost = round(
    known.reduce((sum, r) => sum + r.cost_usd!, 0),
    2,
  )
  return {
    sessions: rows.length,
    subagents: rows.reduce((sum, r) => sum + r.subagents, 0),
    cost_usd: cost,
    unpriced_sessions: rows.length - known.length,
    share_of_cost: totalCost ? round(cost / totalCost, 3) : null,
    top: [...rows]
      .sort((a, b) => (b.cost_usd ?? 0) - (a.cost_usd ?? 0) || b.subagents - a.subagents)
      .slice(0, MAX_FANOUT),
  }
}

/** Nearest-rank percentile. */
export function percentile(values: number[], q: number): number | null {
  const ranked = [...values].sort((a, b) => a - b)
  return ranked[Math.max(0, Math.ceil(q * ranked.length) - 1)] ?? null
}
