import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'

async function app(overrides: Record<string, unknown> = {}) {
  vi.resetModules()
  const { config } = await vi.importActual<typeof import('./config')>('./config')
  vi.doMock('./config', async () => ({
    ...(await vi.importActual<typeof import('./config')>('./config')),
    config: { ...config, clientDistPath: '', isDev: false, devClientPort: 5174, ...overrides },
  }))
  const { createApp } = await import('./app')
  const { testPlatform } = await import('./test-context')
  const platform = testPlatform() as any
  platform.control = { authenticateToken: () => null, authenticateWebSession: () => null }
  return createApp(platform)
}

beforeEach(() => void vi.resetModules())
afterEach(() => void vi.doUnmock('./config'))

describe('dev mode redirect', () => {
  test('redirects unmatched GET requests to the dev client', async () => {
    const dev = await app({ isDev: true, devClientPort: 9999 })
    for (const path of ['/', '/some/path']) {
      const res = await dev.request(path)
      expect(res.status).toBe(302)
      expect(res.headers.get('location')).toBe('http://localhost:9999')
    }
    expect((await dev.request('/api/health')).status).toBe(200)
  })

  test('does not redirect outside dev', async () => {
    expect((await (await app()).request('/')).status).toBe(404)
  })
})

describe('CORS default policy (upstream issue #22)', () => {
  const allowed = async (origin: string, overrides = {}) =>
    (
      await (await app(overrides)).request('/api/health', { headers: { Origin: origin } })
    ).headers.get('access-control-allow-origin')

  test('reflects loopback only, and never allows cookies across origins', async () => {
    expect(await allowed('http://localhost:5174')).toBe('http://localhost:5174')
    expect(await allowed('https://evil.example')).toBeNull()
    const res = await (
      await app()
    ).request('/api/health', {
      headers: { Origin: 'http://localhost:5174' },
    })
    expect(res.headers.get('access-control-allow-credentials')).toBeNull()
  })
})

describe('perimeter', () => {
  test('refuses a Host it was not told about (DNS rebinding)', async () => {
    const at = async (host: string, overrides = {}) =>
      (await (await app(overrides)).request('/api/health', { headers: { Host: host } })).status
    expect(await at('localhost:4990')).toBe(200)
    expect(await at('127.0.0.1:4990')).toBe(200)
    expect(await at('[::1]:4990')).toBe(200)
    expect(await at('192.168.1.5:4990')).toBe(200)
    expect(await at('host.docker.internal:4990')).toBe(200)
    expect(await at('evil.example:4990')).toBe(421)
    expect(await at('127.0.0.1.evil.example')).toBe(421)
    expect(await at('localhost.evil.example')).toBe(421)
    expect(await at('observe.example', { publicUrl: 'https://observe.example' })).toBe(200)
    expect(await at('observe-ai:4990', { allowedHosts: ['observe-ai'] })).toBe(200)
  })

  test('refuses a body that is not JSON, as a form or a no-cors fetch would send', async () => {
    const send = async (type: string) =>
      (
        await (
          await app()
        ).request('/api/events', {
          method: 'POST',
          headers: { 'Content-Type': type },
          body: '{}',
        })
      ).status
    expect(await send('text/plain')).toBe(415)
    expect(await send('application/x-www-form-urlencoded')).toBe(415)
    expect(await send('application/json; charset=utf-8')).toBe(401)
  })

  test('refuses a body over the limit before anyone parses it', async () => {
    const res = await (
      await app({ maxBodyBytes: 100 })
    ).request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'x'.repeat(200) }),
    })
    expect(res.status).toBe(413)
  })

  test('sends the security headers, with HSTS only behind https', async () => {
    const plain = await (await app()).request('/api/health')
    expect(plain.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(plain.headers.get('x-content-type-options')).toBe('nosniff')
    expect(plain.headers.get('strict-transport-security')).toBeNull()
    const tls = await (await app({ publicUrl: 'https://localhost' })).request('/api/health')
    expect(tls.headers.get('strict-transport-security')).toContain('max-age')
  })
})
