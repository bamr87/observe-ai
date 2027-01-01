import { test, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { inferenceStatus, InferenceDetails } from './inference'

test('access rows show HTTP failure and explain the missing model', () => {
  const event = { payload: { context: { path: '/api/chat', status: 503, latency: '10ms' } } }
  expect(inferenceStatus(event).failed).toBe(true)
  const html = renderToStaticMarkup(<InferenceDetails event={event} />)
  expect(html).toContain('Access log only')
  expect(html).toContain('503')
  expect(html).not.toContain('Input tokens')
})

test('Qwen reports its measured counts, caller and visible text', () => {
  const event = {
    payload: {
      model: 'qwen3-8b-cc',
      prompt: '<b>Hello</b>',
      result: 'Hi',
      context: { client: 'Observe digest', status: 200, event_ids: [101, 102] },
      usage: { input_tokens: 23, output_tokens: 2 },
    },
  }
  expect(inferenceStatus(event).summary).toContain('23 in · 2 out')
  const html = renderToStaticMarkup(<InferenceDetails event={event} />)
  for (const text of [
    'qwen3-8b-cc',
    'Observe digest',
    '101, 102',
    '&lt;b&gt;Hello',
    'Hi',
    'Output tokens',
  ])
    expect(html).toContain(text)
})
