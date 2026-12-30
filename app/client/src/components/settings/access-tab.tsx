import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { adminApi, type ContentMode, type TenantDetail, type TokenInfo } from '@/lib/admin-api'
import { currentTenant, currentUser, may } from '@/lib/tenant'
import { cn } from '@/lib/utils'

export const selectClass =
  'h-9 rounded-md border border-input bg-background px-2 text-sm focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50'

const CONTENT: Array<[ContentMode, string, string]> = [
  [
    'redacted',
    'Mask secrets',
    'Keeps prompts and tool output, with recognised credentials masked.',
  ],
  ['metadata', 'Names and counts only', 'Keeps no prompts, commands, file contents or output.'],
  ['full', 'Keep everything', 'Stores events as they are sent, including any secrets in them.'],
]

const ROLES: Array<[string, string]> = [
  ['ingest', 'Send events only'],
  ['machine', 'Report on one machine'],
  ['viewer', 'Read'],
  ['member', 'Read, rename and filter'],
  ['admin', 'Everything in this tenant'],
]

const day = (ms: number | null) => (ms ? new Date(ms).toLocaleDateString() : null)

export function AccessTab() {
  const user = currentUser()
  const tenant = currentTenant()
  if (!may('manage')) {
    return (
      <p className="max-w-prose text-sm text-muted-foreground">
        You are signed in to {tenant?.name} as {user?.name}, with the {user?.role} role. An admin of
        this tenant manages its tokens and what it stores.
      </p>
    )
  }
  return (
    <div className="space-y-8">
      <DataPolicy />
      <Tokens />
      <Audit />
    </div>
  )
}

function DataPolicy() {
  const { data } = useQuery({ queryKey: ['tenant'], queryFn: adminApi.tenant })
  // Mounted once loaded, and again when saved, so the form starts from the truth.
  return data ? <DataPolicyForm key={JSON.stringify(data.settings)} tenant={data} /> : null
}

function DataPolicyForm({ tenant }: { tenant: TenantDetail }) {
  const client = useQueryClient()
  const [content, setContent] = useState(tenant.settings.content)
  const [days, setDays] = useState(String(tenant.settings.retentionDays))
  const save = useMutation({
    mutationFn: () => adminApi.saveSettings({ content, retentionDays: Number(days) }),
    onSuccess: () => {
      toast.success('Data settings saved')
      return client.invalidateQueries({ queryKey: ['tenant'] })
    },
  })
  const changed =
    content !== tenant.settings.content || Number(days) !== tenant.settings.retentionDays

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        save.mutate()
      }}
      className="space-y-4"
    >
      <h3 className="text-sm font-medium">What is stored</h3>
      <fieldset className="space-y-2">
        <legend className="sr-only">Event content</legend>
        {CONTENT.map(([value, label, detail]) => (
          <label key={value} className="flex cursor-pointer gap-3">
            <input
              type="radio"
              name="content"
              className="mt-1"
              checked={content === value}
              onChange={() => setContent(value)}
            />
            <span>
              <span className="block text-sm">{label}</span>
              <span className="block text-xs text-muted-foreground">{detail}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <p className="text-xs text-muted-foreground">
        A change applies to new events. Events already stored stay as they are.
      </p>
      <div className="flex items-center gap-2 text-sm">
        <label htmlFor="retention">Delete events after</label>
        <Input
          id="retention"
          type="number"
          min={0}
          max={3650}
          required
          value={days}
          onChange={(e) => setDays(e.target.value)}
          className="w-24"
        />
        days
        <span className="text-xs text-muted-foreground">0 keeps them for good</span>
      </div>
      <Button type="submit" size="sm" disabled={!changed || days === '' || save.isPending}>
        Save data settings
      </Button>
    </form>
  )
}

function Tokens() {
  const client = useQueryClient()
  const { data = [] } = useQuery({ queryKey: ['tokens'], queryFn: adminApi.tokens })
  const [name, setName] = useState('')
  const [role, setRole] = useState('ingest')
  const [made, setMade] = useState<{ name: string; token: string } | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const refresh = () => client.invalidateQueries({ queryKey: ['tokens'] })

  const create = useMutation({
    mutationFn: () => adminApi.createToken({ name: name.trim(), role }),
    onSuccess: ({ name, token }) => {
      setMade({ name, token })
      setName('')
      return refresh()
    },
  })
  const revoke = useMutation({
    mutationFn: adminApi.revokeToken,
    onSuccess: () => {
      setConfirming(null)
      return refresh()
    },
  })
  const active = data.filter((t) => !t.revokedAt)

  function status(t: TokenInfo) {
    const used = day(t.lastUsedAt)
    const parts = [used ? `last used ${used}` : 'never used']
    if (t.expiresAt) {
      parts.push(`${t.expiresAt < Date.now() ? 'expired' : 'expires'} ${day(t.expiresAt)}`)
    }
    return parts.join(', ')
  }

  return (
    <section className="space-y-4">
      <h3 className="text-sm font-medium">API tokens</h3>
      <ul className="divide-y rounded-md border">
        {active.map((t) => (
          <li key={t.id} className="flex items-center gap-3 px-3 py-2 text-sm">
            <div className="min-w-0 flex-1">
              <div className="truncate">{t.name}</div>
              <div className="text-xs text-muted-foreground">
                {t.role}, {status(t)}
              </div>
            </div>
            {confirming === t.id ? (
              <>
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={revoke.isPending}
                  onClick={() => revoke.mutate(t.id)}
                >
                  Revoke for good
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setConfirming(null)}>
                  Keep
                </Button>
              </>
            ) : (
              <Button
                variant="ghost"
                size="sm"
                aria-label={`Revoke ${t.name}`}
                onClick={() => setConfirming(t.id)}
              >
                Revoke
              </Button>
            )}
          </li>
        ))}
        {active.length === 0 && (
          <li className="px-3 py-4 text-sm text-muted-foreground">
            No tokens yet. Create an ingest token for each machine that runs an agent.
          </li>
        )}
      </ul>

      {made && <NewToken {...made} onDone={() => setMade(null)} />}

      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault()
          create.mutate()
        }}
        className="flex flex-wrap items-end gap-2"
      >
        <div className="min-w-40 flex-1 space-y-1">
          <label htmlFor="token-name" className="text-xs text-muted-foreground">
            Who or what will use it
          </label>
          <Input
            id="token-name"
            value={name}
            maxLength={120}
            placeholder="build server"
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor="token-role" className="block text-xs text-muted-foreground">
            May
          </label>
          <select
            id="token-role"
            className={selectClass}
            value={role}
            onChange={(e) => setRole(e.target.value)}
          >
            {ROLES.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" disabled={!name.trim() || create.isPending}>
          Create token
        </Button>
      </form>
    </section>
  )
}

function NewToken({ name, token, onDone }: { name: string; token: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false)
  return (
    <div role="status" className="space-y-2 rounded-md border border-primary/40 p-3">
      <p className="text-sm">Copy the token for {name} now. It is not shown again.</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded bg-muted px-2 py-1 text-xs">{token}</code>
        <Button
          variant="outline"
          size="sm"
          onClick={async () => {
            await navigator.clipboard.writeText(token)
            setCopied(true)
          }}
        >
          {copied ? <Check /> : <Copy />}
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <Button variant="ghost" size="sm" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  )
}

function Audit() {
  const { data = [] } = useQuery({ queryKey: ['audit'], queryFn: adminApi.audit })
  return (
    <section className="space-y-3">
      <h3 className="text-sm font-medium">Recent changes and access</h3>
      {data.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing recorded yet.</p>
      ) : (
        <ul className={cn('max-h-64 overflow-y-auto rounded-md border text-xs')}>
          {data.map((e) => (
            <li key={e.id} className="flex gap-3 px-3 py-1.5">
              <time
                dateTime={new Date(e.at).toISOString()}
                className="shrink-0 tabular-nums text-muted-foreground"
              >
                {new Date(e.at).toLocaleString()}
              </time>
              <span className="shrink-0">{e.actor}</span>
              <span className="truncate text-muted-foreground" title={e.action}>
                {e.action}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
