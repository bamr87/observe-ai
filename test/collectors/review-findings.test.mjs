import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { analyze, reviewIndex } from '../../collectors/xe/review-findings.mjs'

const dirs = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'observe-review-'))
  dirs.push(dir)
  return join(dir, 'decisions.json')
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const entry = (id = 1) => ({
  id,
  session: 'session' + id,
  provider: 'codex',
  fields: ['prompt'],
  reasons: ['credential pattern'],
})
const stored = { prompt: '[redacted]' }
const address = 'sample.person@company.org'
const fake = 'sk-ant-' + 'x'.repeat(30)
const original = { prompt: address + ' ' + address }
it('keeps exact matches separate from rule and tool groupings and omits originals and keys', () => {
  const state = reviewIndex(temp())
  const rows = new Map()
  for (const id of [1, 2]) {
    const e = entry(id)
    state.classify(e, stored, { prompt: original.prompt + ' ' + fake })
    rows.set(id, e)
  }
  const result = state.list(rows)
  expect(result.findings).toHaveLength(2)
  const person = result.findings.find((f) => f.level === 'review')
  expect(person.count).toBe(2)
  expect(JSON.stringify(result)).not.toContain(address)
  expect(JSON.stringify(result)).not.toContain(fake)
  expect(JSON.stringify(result)).not.toContain(rows.get(1).signals[0].key)
  expect(state.ranges(rows.get(1), stored, original, person.id).prompt).toEqual([
    [0, address.length],
    [address.length + 1, 2 * address.length + 1],
  ])
  expect(state.ranges(rows.get(1), stored, original, 'bad')).toEqual({})
})
it('keeps decisions private across restarts and reopens when a value recurs', () => {
  const file = temp()
  const map = new Map([[1, entry()]])
  const a = reviewIndex(file)
  a.classify(map.get(1), stored, original)
  const id = a.list(map).findings[0].id
  expect(existsSync(file)).toBe(false)
  expect(a.decide(map, id, 'invalid', 1)).toBe(false)
  expect(a.decide(map, id, 'reviewed', 2)).toBe(false)
  expect(a.decide(map, id, 'dismissed', 1)).toBe(true)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(readFileSync(file, 'utf8')).not.toContain(address)
  const b = reviewIndex(file)
  b.classify(map.get(1), stored, original)
  const current = b.list(map).findings[0]
  expect(current.status).toBe('dismissed')
  expect(current.id).not.toBe(id)
  map.set(2, entry(2))
  b.classify(map.get(2), stored, original)
  expect(b.list(map).findings[0]).toMatchObject({ status: 'open', reopened: true })
  expect(b.decide(map, current.id, 'confirmed', 1)).toBe(false)
  for (const status of ['confirmed', 'remediated', 'reviewed', 'open']) {
    expect(b.decide(map, current.id, status, 2)).toBe(true)
    expect(b.list(map).findings[0].status).toBe(status)
  }
})
it('distinguishes recorded payload and model evidence and leaves missing text unknown', () => {
  const e = { ...entry(), provider: 'ollama', hook: 'Inference' }
  const [hit] = analyze(e, { ...original, context: { status: 200 } }, original, 'unit')
  expect(hit).toMatchObject({ storage: 'present', via: 'Local model request' })
  expect(analyze(e, stored, original, 'unit')[0]).toMatchObject({ storage: 'absent', via: null })
  expect(analyze(e, stored, {}, 'unit')[0]).toMatchObject({ storage: 'unknown', kind: 'event' })
})
it('recognizes ordinary utilities and token settings but preserves a simultaneous high priority signal', () => {
  for (const line of ['systemctl --user ', 'sort -u ', 'git push -u ', 'max_output_tokens:']) {
    const p = { prompt: line + '[redacted]' }
    expect(analyze(entry(), p, { prompt: line + '10000' }, 'unit')[0].level).toBe('likely')
    const prompt = line + '1234 password=' + 'u7Q2seZ1hk9Yu90CJqX6B5w'
    expect(analyze(entry(), p, { prompt }, 'unit')[0].level).toBe('high')
  }
  expect(analyze(entry(), { prompt: 'curl -u [redacted]' }, {}, 'unit')[0].level).toBe('review')
})
it('does not equate unknown values across sessions, and limits overflow explicitly', () => {
  const a = analyze(entry(1), { ...stored, tool_use_id: 'call' }, {}, 'unit')[0]
  const b = analyze(entry(2), { ...stored, tool_use_id: 'call' }, {}, 'unit')[0]
  expect(a.key).not.toBe(b.key)
  const prompt = Array.from({ length: 100 }, (_, i) => i + '@example.invalid').join(' ')
  const found = analyze(entry(), stored, { prompt }, 'unit')
  expect(found).toHaveLength(65)
  expect(found.at(-1).label).toBe('Additional matches')
})

it('recognizes quoted markers without lowering the priority of missing or additional originals', () => {
  const flag = { ...entry(), reasons: ['api-key'] }
  const marked = { prompt: '[redacted:api-key]' }
  expect(analyze(flag, marked, marked, 'unit')[0]).toMatchObject({ kind: 'rule', level: 'likely' })
  expect(analyze(flag, marked, {}, 'unit')[0].level).toBe('high')
  const twice = { prompt: marked.prompt + ' ' + marked.prompt }
  expect(analyze(flag, twice, marked, 'unit')[0].level).toBe('high')
  expect(
    analyze({ ...flag, reasons: ['api-key', 'credential pattern'] }, marked, marked, 'unit')[0]
      .level,
  ).toBe('review')
})
it('treats the variable after an empty shell assignment as a separate argument', () => {
  const next = 'MODEL_NAME=an-illustrative-model-842137'
  const result = analyze(entry(), stored, { prompt: 'API_KEY= ' + next }, 'unit')
  expect(result).toHaveLength(1)
  expect(result[0]).toMatchObject({
    kind: 'rule',
    level: 'likely',
    label: 'Empty shell assignment',
  })
  expect(analyze(entry(), stored, { prompt: 'API_KEY=' + next }, 'unit')[0].level).toBe('high')
})
