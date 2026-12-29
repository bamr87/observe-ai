import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Me } from './tenant'

const brief = (id: string) => ({ id, name: id, status: 'active' as const })
const operator: Me = {
  name: 'op',
  role: 'operator',
  permissions: ['read', 'operate'],
  tenant: null,
  tenants: [brief('acme'), brief('globex')],
}

beforeEach(() => {
  vi.resetModules()
  localStorage.clear()
  sessionStorage.clear()
})

describe('tenant scope', () => {
  test('stored values are kept apart, tenant by tenant', async () => {
    const t = await import('./tenant')
    t.enterAs({ ...operator, tenant: brief('acme') })
    t.tenantStorage.setItem('pins', 'a')
    t.enterAs({ ...operator, tenant: brief('globex') })
    expect(t.tenantStorage.getItem('pins')).toBeNull()
    t.enterAs({ ...operator, tenant: brief('acme') })
    expect(t.tenantStorage.getItem('pins')).toBe('a')
  })

  test('an operator returns to the last choice, unless that tenant is gone', async () => {
    const t = await import('./tenant')
    localStorage.setItem('observe-ai:tenant', 'globex')
    t.enterAs(operator)
    expect(t.currentTenant()?.id).toBe('globex')
    sessionStorage.setItem('observe-ai:tenant', 'deleted')
    t.enterAs(operator)
    expect(t.currentTenant()?.id).toBe('acme')
  })

  test("a tenant's own user is never sent to another tenant by a stale choice", async () => {
    const t = await import('./tenant')
    sessionStorage.setItem('observe-ai:tenant', 'globex')
    t.enterAs({ ...operator, tenant: brief('acme'), tenants: [brief('acme')] })
    expect(t.currentTenant()?.id).toBe('acme')
  })

  test('requests and the stream name the tenant; a 401 signs out once', async () => {
    const t = await import('./tenant')
    const fetchSpy = vi.fn().mockImplementation(async () => new Response('{}', { status: 401 }))
    vi.stubGlobal('fetch', fetchSpy)
    const signedOut = vi.fn()
    t.whenSignedOut(signedOut)
    t.enterAs(operator)
    expect(t.streamUrl()).toMatch(/^ws:.*\/api\/events\/stream\?tenant=acme$/)
    await Promise.all([t.apiFetch('/projects'), t.apiFetch('/filters')])
    expect(new Headers(fetchSpy.mock.calls[0][1].headers).get('X-Observe-Tenant')).toBe('acme')
    expect(signedOut).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })
})
