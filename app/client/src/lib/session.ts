// Signing in and out.

import { apiFetch, type Me } from '@/lib/tenant'

type Result = { me: Me; error?: undefined } | { me?: undefined; error: string }

export async function whoAmI(): Promise<Me | null> {
  const res = await apiFetch('/auth/me')
  return res.ok ? ((await res.json()) as Me) : null
}

export async function signIn(credential: { token: string } | { code: string }): Promise<Result> {
  try {
    const res = await apiFetch('/auth/login', { method: 'POST', body: JSON.stringify(credential) })
    const body = await res.json().catch(() => null)
    if (res.ok) return { me: body as Me }
    return { error: body?.error?.message ?? `The server answered ${res.status}` }
  } catch {
    return { error: 'The server cannot be reached. Check that it is running, then try again.' }
  }
}

export async function signOut(): Promise<void> {
  await apiFetch('/auth/logout', { method: 'POST' })
  window.location.hash = ''
  window.location.reload()
}

/**
 * Take a sign-in code out of the address, leaving the view it was for. The code
 * goes before anything else runs: it must not stay in the history.
 */
export function takeCodeFromAddress(): string | null {
  const params = new URLSearchParams(window.location.hash.slice(1))
  const code = params.get('code')
  if (!code) return null
  const view = params.get('view') ?? ''
  const target = view.startsWith('/') ? `#${view}` : ''
  window.history.replaceState(null, '', window.location.pathname + window.location.search + target)
  return code
}
