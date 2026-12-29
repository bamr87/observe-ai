import { describe, test, expect } from 'vitest'
import healthRouter from './health'

describe('GET /health', () => {
  test('identifies the program and says nothing about its data', async () => {
    const res = await healthRouter({ ready: () => true }).request('/health')
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({ ok: true, id: 'observe-ai' })
    expect(Object.keys(body).sort()).toEqual([
      'activeClients',
      'activeConsumers',
      'id',
      'logLevel',
      'ok',
      'runtime',
      'transcriptStatsEnabled',
      'version',
    ])
  })

  test('answers 503 when the control database is not usable', async () => {
    expect((await healthRouter({ ready: () => false }).request('/health')).status).toBe(503)
  })
})
