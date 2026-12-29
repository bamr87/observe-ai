import { expect, test, vi } from 'vitest'
import { api } from './api-client'

test('a session is read to its last page, in order', async () => {
  const pages: Record<string, [number[], string?]> = {
    '/api/sessions/a%20b/events': [[1, 2], '7_2'],
    '/api/sessions/a%20b/events?cursor=7_2': [[], '9_5'],
    '/api/sessions/a%20b/events?cursor=9_5': [[6]],
  }
  const fetchSpy = vi.fn(async (url: string) => {
    const [ids, next] = pages[new URL(url, 'http://x').href.replace('http://x', '')]
    return new Response(JSON.stringify(ids.map((id) => ({ id }))), {
      headers: next ? { 'X-Next-Cursor': next } : {},
    })
  })
  vi.stubGlobal('fetch', fetchSpy)
  expect((await api.getEvents('a b')).map((e) => e.id)).toEqual([1, 2, 6])
  expect(fetchSpy).toHaveBeenCalledTimes(3)
  vi.unstubAllGlobals()
})
