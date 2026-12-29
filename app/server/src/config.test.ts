import { describe, test, expect } from 'vitest'
import { hostPathOf } from './config'

describe('hostPathOf (upstream issue #21)', () => {
  test('joins a Windows host path as text, with its own separator', () => {
    // resolve() inside the Linux container treated C:\... as relative and
    // produced /app/server/C:\Users\...
    expect(hostPathOf('/data/tenants/acme/observe.db', '/data', 'C:\\Users\\me\\data')).toBe(
      'C:\\Users\\me\\data\\tenants\\acme\\observe.db',
    )
  })

  test('joins a POSIX host path', () => {
    expect(hostPathOf('/data/control.db', '/data', '/home/me/.observe-ai/data/')).toBe(
      '/home/me/.observe-ai/data/control.db',
    )
  })

  test('returns the path itself when there is no host path, or it is outside', () => {
    expect(hostPathOf('/data/control.db', '/data', '')).toBe('/data/control.db')
    expect(hostPathOf('/elsewhere/x', '/data', '/home/me')).toBe('/elsewhere/x')
  })
})
