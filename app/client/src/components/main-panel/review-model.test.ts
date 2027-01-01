import { expect, it } from 'vitest'
import type { Entry, Finding } from '@/hooks/use-review'
import { distinctEvents, filterDefaults, groupEvents, sortGroups } from './review-model'
const first: Finding = {
  level: 'high',
  id: 'a',
  label: 'JWT',
  kind: 'value',
  status: 'open',
  lastId: 2,
  count: 2,
  reopened: false,
}
const second: Finding = { ...first, level: 'review', label: 'Email address', id: 'b', count: 1 }
const event: Entry = {
  id: 1,
  at: 100,
  session: 'a',
  provider: 'codex',
  hook: 'PreToolUse',
  fields: ['input'],
  found: ['input'],
  reasons: ['email'],
  tool: 'Bash',
  project: 'red',
  exportedAt: null,
  signals: [
    { id: 'a', storage: 'absent', via: null },
    { id: 'b', storage: 'present', via: null },
  ],
}
const rows = [
  event,
  { ...event, at: 200, id: 2, session: 'b', exportedAt: 201, signals: [event.signals[0]] },
]
const findings = [first, second]
it('counts events once even if they contribute multiple findings', () => {
  const groups = groupEvents(rows, findings, filterDefaults)
  expect(groups).toHaveLength(2)
  expect(distinctEvents(groups)).toHaveLength(2)
  expect(sortGroups(groups, filterDefaults)[0].hits.map((h) => h.entry.id)).toEqual([2, 1])
  expect(groupEvents(rows, findings, { ...filterDefaults, term: 'JWT' })).toHaveLength(1)
  expect(groupEvents(rows, findings, { ...filterDefaults, evidence: 'present' })[0].id).toBe('b')
  expect(
    groupEvents(rows, findings, { ...filterDefaults, evidence: 'download' })[0].hits,
  ).toHaveLength(1)
})
it('pins a half-open interval without losing the session link', () => {
  const groups = groupEvents(rows, findings, filterDefaults, {
    dimension: 'project',
    label: 'red',
    start: 100,
    end: 200,
  })
  expect(distinctEvents(groups).map((e) => e.session)).toEqual(['a'])
  expect(sortGroups(groups, { ...filterDefaults, level: 'high' })).toHaveLength(1)
  expect(groupEvents(rows, findings, { ...filterDefaults, state: 'remediated' })).toHaveLength(0)
})
