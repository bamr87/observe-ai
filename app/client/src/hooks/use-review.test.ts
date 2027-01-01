import { expect, test } from 'vitest'
import { showOriginal } from './use-review'

test('show original text with flags and keep the stored event unchanged', () => {
  const event = {
    id: 1,
    agentId: 'agent',
    timestamp: 500,
    hookName: 'Stop',
    payload: { masked_fields: ['message'], message: '[redacted]' },
  }
  const match = {
    at: 500,
    values: { message: 'test fixture' },
    fields: ['message', 'context'],
    reasons: ['credential pattern'],
  }
  const displayed = showOriginal(event, match)
  expect(displayed.payload).toMatchObject({
    message: 'test fixture',
    flagged_fields: ['message', 'context'],
    unavailable_fields: ['context'],
  })
  expect(event.payload.message).toBe('[redacted]')
  expect(showOriginal(event, { ...match, at: 100 })).toBe(event)
})
