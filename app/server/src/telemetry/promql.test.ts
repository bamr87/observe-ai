// The wall in promql.ts. What PromQL itself makes of these queries was checked
// against Prometheus 3.13: 109,000 selectors of random queries, none without the
// tenant. stack/smoke.mjs asks a real one.

import { describe, expect, test } from 'vitest'
import { seconds, timestamp } from './bounds'
import { scopeQuery } from './promql'

const X = 'claude_code_session_count_total'
const scoped = (query: string, tenant = 'acme') => scopeQuery(query, tenant).scoped
const refusal = (query: string): string => {
  try {
    scopeQuery(query, 'acme')
  } catch (err) {
    return (err as Error).message
  }
  throw new Error(`not refused: ${query}`)
}

describe('the tenant goes into every selector', () => {
  test.each([
    [X, `${X}{tenant="acme"}`],
    [`${X}{}`, `${X}{tenant="acme",}`],
    [`${X} {type="cli",}`, `${X} {tenant="acme",type="cli",}`],
    [`rate(${X}[5m])`, `rate(${X}{tenant="acme"}[5m])`],
    [
      `max_over_time(sum(${X})[6h:5m] offset 1d) @ end()`,
      `max_over_time(sum(${X}{tenant="acme"})[6h:5m] offset 1d) @ end()`,
    ],
    [
      `${X} offset -5m unless ${X} @ 1700000000`,
      `${X}{tenant="acme"} offset -5m unless ${X}{tenant="acme"} @ 1700000000`,
    ],
    [
      `sum(${X}) by (tenant) / on() group_left claude_code_x`,
      `sum(${X}{tenant="acme"}) by (tenant) / on() group_left claude_code_x{tenant="acme"}`,
    ],
  ])('%s', (query, want) => {
    expect(scoped(query)).toBe(want)
  })

  test("a caller's own tenant matcher stands beside it, so it can only narrow", () => {
    expect(scoped(`${X}{tenant="globex"}`)).toBe(`${X}{tenant="acme",tenant="globex"}`)
    expect(scoped(`${X}{tenant=~".*"}`)).toBe(`${X}{tenant="acme",tenant=~".*"}`)
    expect(scoped(`${X}{tenant!="acme"}`)).toBe(`${X}{tenant="acme",tenant!="acme"}`)
  })

  test('what stands in a string stays there', () => {
    for (const text of [
      '"\\"} or up"',
      "'} or up #'",
      '`"} or \\`',
      '"é ünï 日本 \u{1f600}"',
      '"\\u007d or up"',
    ]) {
      expect(scoped(`${X}{type=${text}}`)).toBe(`${X}{tenant="acme",type=${text}}`)
    }
    expect(refusal(`${X}{type=""} or up{a=""}`)).toContain('allowlist')
  })

  test('a tenant id that could end the string is not used', () => {
    for (const id of ['', 'a"b', 'A', '*', 'a,b', 'a/b', 'acme-', 'a\n', 'x'.repeat(64), '.*']) {
      expect(() => scopeQuery(X, id)).toThrow('invalid tenant id')
    }
  })
})

describe('no selector gets past', () => {
  test('a metric outside claude_code_*', () => {
    for (const q of [
      'up',
      'rate(node_cpu_seconds_total[5m])',
      `${X} + process_open_fds`,
      'claude_codex_total',
      'sum by (model) (ALERTS)',
      'job:claude_code_cost:rate5m',
      'claude_code_cost:rate5m',
      'observe_ai_events_ingested_total',
    ]) {
      expect(refusal(q), q).toContain('allowlist')
    }
  })

  test('a metric that is called like a keyword, an aggregation or a function', () => {
    for (const word of [
      'sum',
      'SUM',
      'count',
      'and',
      'or',
      'by',
      'bool',
      'offset',
      'start',
      'rate',
    ]) {
      for (const q of [`${X} + ${word}`, `(${word})`, `rate(${word}[5m])`, `${word} or ${X}`]) {
        expect(refusal(q), q).toMatch(/allowlist|expected|too early/)
      }
      expect(refusal(`${X} + ${word}{job="x"}`), word).toMatch(/allowlist|expected|must follow/)
    }
    expect(refusal(`${X} * on(a) group_left sum`)).toContain('allowlist')
    expect(refusal(`${X} > bool and`)).toContain('allowlist')
    expect(refusal(`sum by (a) sum`)).toContain('allowlist')
  })

  test('a selector without a name, or with a __name__ matcher', () => {
    for (const q of [
      '{__name__=~"claude_code_.*"}',
      'count({__name__!=""})',
      '{job="otel-collector"}',
      '{"claude_code_session_count_total"}',
      `${X} or {job="prometheus"}`,
      `${X}{a="b"}{job="prometheus"}`,
      `sum{job="prometheus"}(${X})`,
    ]) {
      expect(refusal(q), q).toMatch(/must follow|allowlist/)
    }
    expect(refusal(`${X}{__name__=~".+"}`)).toContain('__name__')
    expect(refusal(`${X}{"up"}`)).toContain('label matchers')
    expect(refusal(`${X}{a="b" or __name__="up"}`)).toContain('expected ,')
    // Grouping by the name selects nothing new.
    expect(scopeQuery(`count by (__name__) (${X})`, 'acme').metrics).toEqual([X])
  })

  test('info(), an unknown function, a comment, an odd space, a second query', () => {
    expect(refusal(`info(${X})`)).toContain('not allowed')
    expect(refusal(`evil(${X})`)).toContain('not allowed')
    expect(refusal(`RATE(${X}[5m])`)).toContain('not allowed')
    expect(refusal(`${X} (up)`)).toContain('not allowed')
    for (const c of ['# and up', '#', '\u00a0or up', '\u2028or up', '\ufeff', ';up', '\\', '.up']) {
      expect(refusal(`${X} ${c}`), c).toContain('unexpected')
    }
    for (const tail of ['up', `${X}`, '"a"', '5', '{a="b"} {c="d"}', 'time()']) {
      expect(refusal(`${X} ${tail}`), tail).toMatch(/unexpected|must follow/)
    }
  })

  test('a query that is empty, unfinished, too long, or about nothing', () => {
    for (const q of ['', '  ', `(${X}`, `${X})`, `${X} +`, `${X}{a="b"`, `${X}[5m`, `${X}{a="b}`]) {
      expect(refusal(q), q).toBeTruthy()
    }
    for (const q of ['vector(1)', '1 + 1', '"a"', 'time()']) {
      expect(refusal(q), q).toContain('selects no')
    }
    expect(refusal(`${X} ${' '.repeat(2000)}`)).toContain('the limit is 2000')
  })

  test('a long query is read in a moment', () => {
    const started = performance.now()
    for (const q of [
      '('.repeat(2000),
      '-'.repeat(2000),
      '1'.repeat(2000),
      '1h'.repeat(1000),
      `"${'\\'.repeat(1999)}`,
      `"${'a'.repeat(1999)}`,
      'a'.repeat(2000),
      `${X}{${'a="b",'.repeat(300)}`,
    ]) {
      refusal(q)
    }
    expect(performance.now() - started).toBeLessThan(200)
  })
})

describe('who a series is about', () => {
  test('cannot be matched, grouped on, joined, ordered by or copied', () => {
    for (const q of [
      `label_replace(${X}, "acct", "$1", "user_account_uuid", "(.*)")`,
      `label_join(${X}, "org", ",", "organization_id")`,
      `label_join(${X}, 'a', ',', \`user.account_uuid\`)`,
      `label_replace(${X}, "a", "$1", "\\x75ser_email", "(.*)")`,
      `label_replace(${X}, "a", "$1", "\\165ser_email", "(.*)")`,
      `label_replace(${X}, "a", "$1", "\\u0075ser_email", "(.*)")`,
      `label_replace(${X}, "a", "$1", "\\U00000075ser_email", "(.*)")`,
      `${X}{user_account_uuid=~"8.*"}`,
      `count(${X}{organization_id!=""})`,
      `sum by (user_email) (${X})`,
      `sum by ("user_email") (${X})`,
      `sum without (session_id, user_id) (${X})`,
      `${X} * on (session_id) group_left (process_owner) claude_code_cost_usage_USD_total`,
      `sort_by_label(${X}, "user_account_id")`,
    ]) {
      expect(refusal(q), q).toContain('identity label')
    }
    expect(refusal(`${X}{type="\\q"}`)).toContain('escape')
    expect(refusal(`${X}{type="\\U7fffffff"}`)).toContain('escape')
  })
})

describe('how much a query may read', () => {
  test('30 days, in every range', () => {
    expect(refusal(`increase(${X}[31d])`)).toContain('30 days')
    expect(refusal(`increase(${X}[2592001])`)).toContain('30 days')
    expect(refusal(`max_over_time(${X}[45d:1h])`)).toContain('30 days')
    expect(refusal(`max_over_time(rate(${X}[5m])[5w:1h])`)).toContain('30 days')
    expect(scoped(`increase(${X}[30d])`)).toContain('[30d]')
  })

  test('a subquery has a limited number of steps', () => {
    expect(refusal(`max_over_time(${X}[30d:1ms])`)).toContain('steps')
    expect(refusal(`max_over_time(${X}[30d:0s])`)).toContain('steps')
    expect(refusal(`max_over_time(${X}[30d:])`)).toContain('steps')
    expect(scoped(`max_over_time(${X}[30d:5m])`)).toContain('[30d:5m]')
  })

  test('durations and times', () => {
    expect(['1h30m', '10ms', '1y2w3d4h5m6s7ms', '300'].map(seconds)).toEqual([
      5400, 0.01, 33019506.007, 300,
    ])
    for (const bad of ['12345678901s', '', '1h 30m', '-5m', '5M']) {
      expect(() => seconds(bad), bad).toThrow('not a duration')
    }
    const now = 1_800_000_000
    expect(['now', 'now-6h', '6h', '1763200000'].map((t) => timestamp(t, now))).toEqual([
      now,
      now - 21_600,
      now - 21_600,
      1763200000,
    ])
    const ten = Date.UTC(2026, 10, 15, 10) / 1000
    for (const t of [
      '2026-11-15T10:00:00Z',
      '2026-11-15 10:00',
      '2026-11-15T10:00:00.000000+00:00',
      '2026-11-15T05:00:00-0500',
    ]) {
      expect(timestamp(t, now), t).toBe(ten)
    }
    for (const bad of ['yesterday', '1', '2026', '2026-13-01', '2026-11-15T99:00', 'Nov 15 2026']) {
      expect(() => timestamp(bad, now), bad).toThrow('not a time')
    }
  })
})

test('ordinary queries are accepted', () => {
  for (const q of [
    'sum by (model, type) (increase(claude_code_token_usage_tokens_total[24h] anchored))',
    `topk(5, sum without (session_id) (rate(claude_code_active_time_seconds_total{type="cli"}[5m])))`,
    `label_replace(${X}, "s", "$1", "session_id", "(.{8}).*")`,
    'histogram_quantile(0.9, sum by (le) (rate(claude_code_x_bucket[1h])))',
    `${X} > bool 0`,
    `increase(${X}[1h30m]) offset 10ms > 1e3 or claude_code_x > 0x1f`,
    `sum(${X}) by (model) / ignoring(model) group_left() sum(${X})`,
    `-${X} + time() - NaN * Inf`,
    `clamp_max(${X}, 5) AND (${X} OR ${X})`,
  ]) {
    expect(scopeQuery(q, 'acme').metrics.length, q).toBeGreaterThan(0)
  }
})
