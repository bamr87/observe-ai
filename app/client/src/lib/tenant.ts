// Which tenant this page is showing, and everything that has to follow it.
//
// The tenant is fixed for the life of the page: switching reloads. Project ids
// are small numbers that repeat across tenants, so a cache, a stored label or an
// open stream that outlived a switch could show, or delete, the wrong thing.

import { API_BASE } from '@/config/api'

export interface TenantBrief {
  id: string
  name: string
  status: 'active' | 'suspended'
}

export interface Me {
  name: string
  role: string
  permissions: string[]
  /** The caller's own tenant. Null for an operator, who chooses one. */
  tenant: TenantBrief | null
  tenants: TenantBrief[]
}

const CHOICE_KEY = 'observe-ai:tenant'

let me: Me | null = null
let tenantId: string | null = null
let onSignedOut = () => window.location.reload()

export const currentUser = () => me
export const currentTenant = () => me?.tenants.find((t) => t.id === tenantId) ?? null
export const may = (permission: string) => me?.permissions.includes(permission) ?? false

/** Each tab keeps its own choice; a new tab starts from the last one made. */
export function enterAs(user: Me): void {
  me = user
  const remembered = sessionStorage.getItem(CHOICE_KEY) ?? localStorage.getItem(CHOICE_KEY)
  const choice = user.tenant ?? user.tenants.find((t) => t.id === remembered) ?? user.tenants[0]
  tenantId = choice?.id ?? null
  if (tenantId) sessionStorage.setItem(CHOICE_KEY, tenantId)
}

export function switchTenant(id: string): void {
  sessionStorage.setItem(CHOICE_KEY, id)
  localStorage.setItem(CHOICE_KEY, id)
  window.location.hash = ''
  window.location.reload()
}

export function whenSignedOut(handler: () => void): void {
  onSignedOut = handler
}

/** `fetch` for the API: names the tenant, and notices when the session is over. */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  if (tenantId) headers.set('X-Observe-Tenant', tenantId)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const res = await fetch(`${API_BASE}${path}`, { ...init, headers })
  if (res.status === 401 && me) {
    me = null
    onSignedOut()
  }
  return res
}

export function streamUrl(): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
  const query = tenantId ? `?tenant=${encodeURIComponent(tenantId)}` : ''
  return `${scheme}://${window.location.host}${API_BASE}/events/stream${query}`
}

/** localStorage, with a separate set of keys for each tenant. */
const scoped = (key: string) => (tenantId ? `${tenantId}/${key}` : key)
export const tenantStorage = {
  getItem: (key: string) => localStorage.getItem(scoped(key)),
  setItem: (key: string, value: string) => localStorage.setItem(scoped(key), value),
  removeItem: (key: string) => localStorage.removeItem(scoped(key)),
}
