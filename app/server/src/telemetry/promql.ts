// The wall between a tenant and Prometheus, which has none of its own.
//
// A query is read token by token and refused unless every place where PromQL
// could name a series names a claude_code_* metric. Then `tenant="…"` goes into
// each of those selectors. Matchers are joined by AND, so whatever else the
// caller wrote there can only narrow the result.
//
// Which place names a series depends on position, not on the word: PromQL lets a
// metric be called `sum` or `and`. So the reader keeps track of whether a value or
// an operator comes next, and a word that does not fit is refused.

import { BadQuery, DURATION, MAX_QUERY_CHARS, MAX_WINDOW_S, seconds } from './bounds'
import { tenantMatcher } from './scope'

const METRIC = /^claude_code_[A-Za-z0-9_]+$/

/** Who a series is about, in both spellings that Prometheus may store. */
export const IDENTITY_LABELS = new Set([
  'user_email',
  'user_id',
  'user_account_id',
  'user_account_uuid',
  'organization_id',
  'process_owner',
  'user.email',
  'user.id',
  'user.account_id',
  'user.account_uuid',
  'organization.id',
  'process.owner',
])

const words = (list: string) => new Set(list.split(/\s+/).filter(Boolean))
const AGGREGATORS = words(`sum min max avg group stddev stdvar count count_values bottomk topk
  quantile limitk limit_ratio`)
/**
 * Every function that reads only the series it is given. info() is left out on
 * purpose: it joins target_info, which the caller did not name.
 */
const FUNCTIONS = words(`abs absent absent_over_time acos acosh asin asinh atan atanh avg_over_time
  ceil changes clamp clamp_max clamp_min cos cosh count_over_time day_of_month day_of_week
  day_of_year days_in_month deg delta deriv double_exponential_smoothing end exp first_over_time
  floor histogram_avg histogram_count histogram_fraction histogram_quantile histogram_stddev
  histogram_stdvar histogram_sum holt_winters hour idelta increase irate label_join label_replace
  last_over_time ln log10 log2 mad_over_time max_over_time min_over_time minute month pi
  predict_linear present_over_time quantile_over_time rad rate resets round scalar sgn sin sinh sort
  sort_by_label sort_by_label_desc sort_desc sqrt start stddev_over_time stdvar_over_time step
  sum_over_time tan tanh time timestamp ts_of_first_over_time ts_of_last_over_time
  ts_of_max_over_time ts_of_min_over_time vector year`)

const MATCHERS = new Set(['=', '!=', '=~', '!~'])
const BINARY = new Set(['+', '-', '*', '/', '%', '^', '==', '!=', '<', '>', '<=', '>='])
const SET_OPERATORS = new Set(['and', 'or', 'unless', 'atan2'])
/** What Prometheus itself allows a range query. A subquery it does not count. */
const MAX_SUBQUERY_STEPS = 11_000
const DEFAULT_STEP_S = 30

interface Token {
  kind: 'space' | 'string' | 'number' | 'word' | 'mark' | 'end'
  text: string
  end: number
}

const TOKEN = new RegExp(
  [
    String.raw`(?<space>[ \t\r\n]+)`,
    String.raw`(?<string>"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\x60[^\x60]*\x60)`,
    String.raw`(?<number>0[xX][0-9a-fA-F]+|${DURATION}|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)`,
    String.raw`(?<word>[A-Za-z_][A-Za-z0-9_:]*)`,
    String.raw`(?<mark>=~|!~|!=|==|<=|>=|[-+*/%^<>=,(){}[\]@:])`,
  ].join('|'),
  'y',
)

const ESCAPE =
  /\\(?:([abfnrtv\\'"])|x([0-9a-fA-F]{2})|([0-7]{3})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([\s\S]))/g
const SIMPLE: Record<string, string> = {
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
}

/** What a string token stands for: "\x75ser_email" is user_email. */
function unquote(token: string): string {
  if (token[0] === '`') return token.slice(1, -1)
  return token.slice(1, -1).replace(ESCAPE, (_all, simple, x, octal, u4, u8, unknown) => {
    if (simple) return SIMPLE[simple] ?? simple
    if (unknown !== undefined) throw new BadQuery(`unknown escape sequence \\${unknown}`)
    const code = octal ? parseInt(octal, 8) : parseInt(x ?? u4 ?? u8, 16)
    if (code > 0x10ffff) throw new BadQuery('an escape is out of range')
    return String.fromCodePoint(code)
  })
}

function tokenize(query: string): Token[] {
  const tokens: Token[] = []
  let at = 0
  while (at < query.length) {
    TOKEN.lastIndex = at
    const hit = TOKEN.exec(query)
    if (!hit) {
      throw new BadQuery(
        `unexpected '${query[at]}' at ${at} (comments and UTF-8 names are not accepted)`,
      )
    }
    const [kind, text] = Object.entries(hit.groups!).find(([, t]) => t !== undefined)!
    at += text.length
    if (kind !== 'space') tokens.push({ kind: kind as Token['kind'], text, end: at })
  }
  return tokens
}

/** A reader over the tokens of one query. It throws at the first thing it does not know. */
class Reader {
  readonly metrics = new Set<string>()
  /** Text to insert, by its place in the query. */
  readonly inserts: Array<{ at: number; text: string }> = []
  private i = 0

  constructor(
    private tokens: Token[],
    private matcher: string,
  ) {}

  private peek(ahead = 0): Token {
    return this.tokens[this.i + ahead] ?? { kind: 'end', text: 'the end', end: -1 }
  }
  private is(text: string, ahead = 0): boolean {
    const t = this.peek(ahead)
    return t.kind === 'mark' && t.text === text
  }
  private take(text: string): boolean {
    if (!this.is(text)) return false
    this.i++
    return true
  }
  private expect(text: string, where: string): void {
    if (!this.take(text)) throw new BadQuery(`${where}: expected ${text}, not ${this.peek().text}`)
  }
  /** Keywords are the same in any case. Functions and metrics are not. */
  private takeWord(...any: string[]): boolean {
    const t = this.peek()
    if (t.kind !== 'word' || !any.includes(t.text.toLowerCase())) return false
    this.i++
    return true
  }

  read(): void {
    let open = 0
    let value = true // what may come next: a value, else an operator
    while (this.peek().kind !== 'end') {
      if (this.take('(')) {
        if (!value) throw new BadQuery('unexpected (')
        open++
      } else if (this.is(')')) {
        // `time()` closes where a value could stand.
        if (open === 0 || (value && !this.is('(', -1))) throw new BadQuery('unexpected )')
        this.i++
        open--
        value = false
      } else if (value) {
        value = this.value()
      } else {
        value = this.after(open)
      }
    }
    if (value || open > 0) throw new BadQuery('the query ends too early')
    if (this.metrics.size === 0) throw new BadQuery('the query selects no claude_code_* metric')
  }

  /** Where a value is due. True when one still is: after a sign, or a function's name. */
  private value(): boolean {
    const t = this.peek()
    this.i++
    if (t.kind === 'number' || t.kind === 'string') return false
    if (t.text === '+' || t.text === '-') return true
    if (t.text === '{') {
      throw new BadQuery('a {...} selector must follow a claude_code_* metric name')
    }
    if (t.kind !== 'word') throw new BadQuery(`unexpected ${t.text}`)

    const lower = t.text.toLowerCase()
    if (lower === 'inf' || lower === 'nan') return false
    if (AGGREGATORS.has(lower)) {
      if (this.takeWord('by', 'without')) this.labels()
      if (this.is('(')) return true
    } else if (this.is('(')) {
      if (!FUNCTIONS.has(t.text)) throw new BadQuery(`function ${t.text}() is not allowed here`)
      return true
    }
    if (!METRIC.test(t.text)) {
      throw new BadQuery(`metric '${t.text}' is outside the allowlist: only claude_code_* metrics`)
    }
    this.metrics.add(t.text)
    this.selector(t.end)
    return false
  }

  /** After a value. True when the next thing has to be a value again. */
  private after(open: number): boolean {
    const t = this.peek()
    this.i++
    if (t.kind === 'mark') {
      if (BINARY.has(t.text)) return this.matching()
      if (t.text === ',' && open > 0) return true
      if (t.text === '[') return this.range()
      if (t.text === '@') {
        if (this.takeWord('start', 'end')) {
          this.expect('(', '@')
          this.expect(')', '@')
        } else this.number('@')
        return false
      }
    }
    if (t.kind === 'word') {
      const lower = t.text.toLowerCase()
      if (SET_OPERATORS.has(lower)) return this.matching()
      if (lower === 'offset') return this.number('offset')
      if (lower === 'anchored' || lower === 'smoothed') return false
      if (lower === 'by' || lower === 'without') return this.labels()
    }
    if (t.text === '{') {
      throw new BadQuery('a {...} selector must follow a claude_code_* metric name')
    }
    throw new BadQuery(`unexpected ${t.text}: an operator was due`)
  }

  private number(where: string): false {
    if (!this.take('-')) this.take('+')
    if (this.peek().kind !== 'number') throw new BadQuery(`${where} takes a number or a duration`)
    this.i++
    return false
  }

  /** What may stand between a binary operator and its right side. */
  private matching(): true {
    this.takeWord('bool')
    if (this.takeWord('on', 'ignoring')) this.labels()
    if (this.takeWord('group_left', 'group_right') && this.is('(')) this.labels()
    return true
  }

  private labels(): false {
    this.expect('(', 'a list of labels')
    while (!this.take(')')) {
      const { kind, text } = this.peek()
      if (kind !== 'word' && kind !== 'string') {
        throw new BadQuery(`a list of labels cannot hold ${text}`)
      }
      this.i++
      if (!this.is(')')) this.expect(',', 'a list of labels')
    }
    return false
  }

  /** The tenant goes in first, so that nothing the caller wrote stands before it. */
  private selector(end: number): void {
    if (!this.take('{')) {
      this.inserts.push({ at: end, text: `{${this.matcher}}` })
      return
    }
    this.inserts.push({ at: this.peek(-1).end, text: `${this.matcher},` })
    while (!this.take('}')) {
      const [name, operator, wanted] = [this.peek(), this.peek(1), this.peek(2)]
      if (name.kind !== 'word' || !MATCHERS.has(operator.text) || wanted.kind !== 'string') {
        throw new BadQuery('label matchers must be label="value" (=, !=, =~ or !~)')
      }
      if (name.text === '__name__') {
        throw new BadQuery(
          'a __name__ matcher can select any metric; name the claude_code_* metric instead',
        )
      }
      this.i += 3
      if (!this.is('}')) this.expect(',', 'a selector')
    }
  }

  /** [5m], or a subquery: [6h:5m], [6h:]. */
  private range(): false {
    const duration = () => {
      const { kind, text } = this.peek()
      if (kind !== 'number') throw new BadQuery(`a [range] takes durations, not ${text}`)
      this.i++
      return seconds(text)
    }
    const wide = duration()
    if (wide > MAX_WINDOW_S) throw new BadQuery('a [range] is longer than 30 days')
    if (this.take(':')) {
      const step = this.is(']') ? DEFAULT_STEP_S : duration()
      if (wide / step > MAX_SUBQUERY_STEPS) {
        throw new BadQuery(`a subquery has over ${MAX_SUBQUERY_STEPS} steps; give it a longer one`)
      }
    }
    this.expect(']', 'a [range]')
    return false
  }
}

/** The metrics a query reads, and the query as this tenant may ask it. */
export function scopeQuery(query: string, tenant: string): { metrics: string[]; scoped: string } {
  if (query.trim() === '') throw new BadQuery('query is empty')
  if (query.length > MAX_QUERY_CHARS) {
    throw new BadQuery(`query is ${query.length} characters; the limit is ${MAX_QUERY_CHARS}`)
  }
  const tokens = tokenize(query)
  // Not as a matcher, which can guess a value one letter at a time; not in a list
  // of labels; and not as a string, from which label_replace copies the value into
  // a label that the answer keeps.
  for (const { kind, text } of tokens) {
    const name = kind === 'word' ? text : kind === 'string' ? unquote(text) : null
    if (name !== null && IDENTITY_LABELS.has(name)) {
      throw new BadQuery(`'${name}' is an identity label: a query may not match, group or copy it`)
    }
  }
  const reader = new Reader(tokens, tenantMatcher(tenant))
  reader.read()
  let scoped = ''
  let from = 0
  for (const { at, text } of reader.inserts) {
    scoped += query.slice(from, at) + text
    from = at
  }
  return { metrics: [...reader.metrics].sort(), scoped: scoped + query.slice(from) }
}
