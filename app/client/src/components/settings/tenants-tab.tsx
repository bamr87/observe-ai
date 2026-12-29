import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { adminApi, type TenantDetail } from '@/lib/admin-api'
import { formatBytes } from '@/lib/format-bytes'
import { currentTenant, switchTenant } from '@/lib/tenant'

const MB = 1024 * 1024

export function TenantsTab() {
  const { data = [] } = useQuery({ queryKey: ['tenants'], queryFn: adminApi.tenants })
  const [editing, setEditing] = useState<string | null>(null)
  const client = useQueryClient()
  const setStatus = useMutation({
    mutationFn: (t: TenantDetail) =>
      adminApi.updateTenant(t.id, { status: t.status === 'active' ? 'suspended' : 'active' }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['tenants'] }),
  })

  return (
    <div className="space-y-8">
      <ul className="divide-y rounded-md border">
        {data.map((t) => (
          <li key={t.id} className="px-3 py-2">
            <div className="flex items-center gap-2 text-sm">
              <div className="min-w-0 flex-1">
                <div className="truncate">{t.name}</div>
                <div className="text-xs text-muted-foreground">
                  {t.id}, {formatBytes(t.sizeBytes)}
                  {t.status === 'suspended' && (
                    <span className="text-destructive">, suspended</span>
                  )}
                </div>
              </div>
              {t.id === currentTenant()?.id ? (
                <span className="px-3 text-xs text-muted-foreground">On screen</span>
              ) : (
                <Button variant="ghost" size="sm" onClick={() => switchTenant(t.id)}>
                  Open
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={editing === t.id}
                onClick={() => setEditing(editing === t.id ? null : t.id)}
              >
                Limits
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={setStatus.isPending}
                onClick={() => setStatus.mutate(t)}
              >
                {t.status === 'active' ? 'Suspend' : 'Resume'}
              </Button>
            </div>
            {editing === t.id && <Limits tenant={t} onDone={() => setEditing(null)} />}
          </li>
        ))}
      </ul>
      <CreateTenant onCreated={() => client.invalidateQueries({ queryKey: ['tenants'] })} />
      <p className="max-w-prose text-xs text-muted-foreground">
        Suspending stops a tenant&apos;s tokens at once and keeps its data. Deleting a tenant is
        done on the server, with the admin command line.
      </p>
    </div>
  )
}

function Limits({ tenant, onDone }: { tenant: TenantDetail; onDone: () => void }) {
  const client = useQueryClient()
  const [rate, setRate] = useState(String(tenant.settings.maxEventsPerMinute))
  const [traffic, setTraffic] = useState(String(Math.round(tenant.settings.maxBytesPerMinute / MB)))
  const [size, setSize] = useState(String(Math.round(tenant.settings.maxDbBytes / MB)))
  const [transcripts, setTranscripts] = useState(tenant.settings.transcripts)
  const save = useMutation({
    mutationFn: () =>
      adminApi.updateTenant(tenant.id, {
        settings: {
          maxEventsPerMinute: Number(rate),
          maxBytesPerMinute: Number(traffic) * MB,
          maxDbBytes: Number(size) * MB,
          transcripts,
        },
      }),
    onSuccess: () => {
      toast.success(`Limits saved for ${tenant.name}`)
      onDone()
      return client.invalidateQueries({ queryKey: ['tenants'] })
    },
  })
  const field = (key: string, label: string, value: string, set: (v: string) => void) => (
    <div className="space-y-1">
      <label htmlFor={`${tenant.id}-${key}`} className="block text-xs text-muted-foreground">
        {label}
      </label>
      <Input
        id={`${tenant.id}-${key}`}
        type="number"
        min={0}
        required
        className="w-36"
        value={value}
        onChange={(e) => set(e.target.value)}
      />
    </div>
  )
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        save.mutate()
      }}
      className="mt-3 space-y-3 border-t pt-3"
    >
      <div className="flex flex-wrap gap-3">
        {field('rate', 'Events a minute (0: no limit)', rate, setRate)}
        {field('traffic', 'MB a minute (0: no limit)', traffic, setTraffic)}
        {field('size', 'Storage in MB (0: no limit)', size, setSize)}
      </div>
      <label className="flex max-w-prose cursor-pointer gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={transcripts}
          onChange={(e) => setTranscripts(e.target.checked)}
        />
        <span>
          Read transcripts from this server&apos;s disk
          <span className="block text-xs text-muted-foreground">
            One tenant can have this, and only if every transcript on the server is its own.
          </span>
        </span>
      </label>
      <Button type="submit" size="sm" disabled={!rate || !traffic || !size || save.isPending}>
        Save limits
      </Button>
    </form>
  )
}

export function CreateTenant({ onCreated }: { onCreated: (tenant: TenantDetail) => void }) {
  const [name, setName] = useState('')
  const [id, setId] = useState('')
  const [idTouched, setIdTouched] = useState(false)
  const create = useMutation({
    mutationFn: () => adminApi.createTenant({ id, name: name.trim() }),
    onSuccess: (tenant) => {
      toast.success(`Created ${tenant.name}`)
      setName('')
      setId('')
      setIdTouched(false)
      onCreated(tenant)
    },
  })
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        create.mutate()
      }}
      className="flex flex-wrap items-end gap-2"
    >
      <div className="min-w-40 flex-1 space-y-1">
        <label htmlFor="tenant-name" className="text-xs text-muted-foreground">
          Tenant name
        </label>
        <Input
          id="tenant-name"
          value={name}
          maxLength={120}
          onChange={(e) => {
            setName(e.target.value)
            if (!idTouched) setId(slug(e.target.value))
          }}
        />
      </div>
      <div className="min-w-32 flex-1 space-y-1">
        <label htmlFor="tenant-id" className="text-xs text-muted-foreground">
          Id (cannot be changed later)
        </label>
        <Input
          id="tenant-id"
          value={id}
          maxLength={63}
          pattern="[a-z0-9]([a-z0-9\-]*[a-z0-9])?"
          title="Lowercase letters, digits and inner hyphens"
          onChange={(e) => {
            setIdTouched(true)
            setId(e.target.value)
          }}
        />
      </div>
      <Button type="submit" disabled={!name.trim() || !id || create.isPending}>
        Create tenant
      </Button>
    </form>
  )
}

const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '')
