import { useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { signIn } from '@/lib/session'
import type { Me } from '@/lib/tenant'

interface SignInProps {
  /** Why the page is asking, when it is not simply the first visit. */
  notice?: string
  onSignedIn: (me: Me) => void
}

export function SignIn({ notice, onSignedIn }: SignInProps) {
  const [token, setToken] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    const result = await signIn({ token: token.trim() })
    setBusy(false)
    if (result.me) onSignedIn(result.me)
    else setError(result.error)
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
      <form onSubmit={submit} className="w-full max-w-sm space-y-5">
        <div>
          <h1 className="text-xl font-semibold">Sign in to Observe AI</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {notice ?? 'Use the API token your administrator gave you.'}
          </p>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="token" className="text-sm font-medium">
            API token
          </label>
          <Input
            id="token"
            type="password"
            autoFocus
            autoComplete="current-password"
            spellCheck={false}
            placeholder="oai_…"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            aria-invalid={!!error}
            aria-describedby={error ? 'sign-in-error' : undefined}
          />
          {error && (
            <p id="sign-in-error" role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
        <Button type="submit" className="w-full" disabled={busy || !token.trim()}>
          {busy ? 'Signing in…' : 'Sign in'}
        </Button>
        <p className="border-t pt-4 text-sm text-muted-foreground">
          Running it on your own machine? Type <code className="text-foreground">/observe</code> in
          Claude Code to open this page already signed in.
        </p>
      </form>
    </main>
  )
}
