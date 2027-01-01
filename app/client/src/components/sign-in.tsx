import { useEffect, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { signIn, whoAmI } from '@/lib/session'
import type { Me } from '@/lib/tenant'

interface SignInProps {
  notice?: string
  onSignedIn: (me: Me) => void
}

export function SignIn({ notice, onSignedIn }: SignInProps) {
  const [token, setToken] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [number, setNumber] = useState('')
  const local = ['127.0.0.1:4990', 'localhost:4990'].includes(window.location.host)

  useEffect(() => {
    // The launcher may have signed this profile in from another tab.
    const check = () => {
      if (!busy)
        void whoAmI()
          .then((me) => {
            if (me) onSignedIn(me)
          })
          .catch(() => {
            setError('Could not reach Observe AI. Reload this tab to retry.')
          })
    }
    window.addEventListener('focus', check)
    return () => window.removeEventListener('focus', check)
  }, [busy, onSignedIn])

  async function login(credential: { token: string } | { code: string }) {
    const result = await signIn(credential)
    if (!result.me) throw new Error(result.error)
    const me = await whoAmI()
    if (!me)
      throw new Error(
        'This browser blocked the session cookie. Open this address in a regular browser tab on the Deck.',
      )
    onSignedIn(me)
  }

  async function requestAccess() {
    setBusy(true)
    setError(undefined)
    const value = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0')
    setNumber(value)
    try {
      const res = await fetch('/api/auth/desktop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Observe-Approval': 'viewer' },
        body: JSON.stringify({ number: value }),
        signal: AbortSignal.timeout(80000),
      })
      const reply = await res.json()
      if (!res.ok || !reply.code)
        throw new Error(reply.error || 'The Deck could not confirm this sign-in.')
      await login({ code: reply.code })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed. Try again.')
    } finally {
      setNumber('')
      setBusy(false)
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      await login({ token: token.trim() })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.')
    } finally {
      setToken('')
      setBusy(false)
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
      <section className="w-full max-w-sm space-y-5">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <img alt="" width="24" height="24" src="/favicon.svg" />
          Observe AI
        </div>
        <div>
          <h1 className="text-xl font-semibold">
            {number ? 'Confirm on the Deck' : 'Open your agent dashboard'}
          </h1>
          <p className="mt-2 text-sm text-muted-foreground leading-relaxed">
            {number
              ? 'Check that the desktop prompt shows the same number, then select Allow viewer.'
              : (notice ??
                (local
                  ? 'Approve this browser on the Deck for 12 hours of read-only access to local conversations.'
                  : 'Sign in with your Observe AI credentials.'))}
          </p>
        </div>
        {local &&
          (number ? (
            <div
              role="status"
              className="py-5 text-center text-3xl tracking-widest font-mono bg-muted rounded-md"
            >
              {number}
            </div>
          ) : (
            <Button type="button" className="w-full" onClick={requestAccess} disabled={busy}>
              Sign in with Deck
            </Button>
          ))}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <details open={!local} className="border-t pt-4">
          <summary className="cursor-pointer text-sm text-muted-foreground">
            Other sign-in options
          </summary>
          <form onSubmit={submit} className="mt-3 space-y-3">
            <label htmlFor="token" className="text-sm">
              Observe AI token
            </label>
            <Input
              id="token"
              type="password"
              autoComplete="current-password"
              spellCheck={false}
              placeholder="oai_…"
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
            <Button type="submit" className="w-full" disabled={busy || !token.trim()}>
              Sign in with token
            </Button>
          </form>
        </details>
      </section>
    </main>
  )
}
