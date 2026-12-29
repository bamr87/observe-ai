import { Building2, Check, ChevronsUpDown, LogOut } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { signOut } from '@/lib/session'
import { currentTenant, currentUser, switchTenant } from '@/lib/tenant'
import { cn } from '@/lib/utils'

/** Which tenant is on screen, who is signed in, and the way to change either. */
export function AccountMenu({ collapsed }: { collapsed: boolean }) {
  const user = currentUser()
  const tenant = currentTenant()
  if (!user) return null
  const name = tenant?.name ?? 'No tenant yet'

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Tenant: ${name}. Switch tenant or sign out`}
        title={name}
        className={cn(
          'flex items-center rounded-md text-sm hover:bg-sidebar-accent focus-visible:outline-2',
          collapsed ? 'mx-auto my-1 h-7 w-7 justify-center' : 'm-2 h-8 gap-2 px-2',
        )}
      >
        <Building2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        {!collapsed && (
          <>
            <span className="truncate">{name}</span>
            {tenant?.status === 'suspended' && (
              <span className="shrink-0 text-xs text-destructive">suspended</span>
            )}
            <ChevronsUpDown className="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[60vh] min-w-56 overflow-y-auto">
        <DropdownMenuLabel className="font-normal">
          <div className="text-sm">{user.name}</div>
          <div className="text-xs text-muted-foreground">{user.role}</div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {user.tenants.length > 1 &&
          user.tenants.map((t) => (
            <DropdownMenuItem
              key={t.id}
              onSelect={() => t.id !== tenant?.id && switchTenant(t.id)}
              className="gap-2"
            >
              <Check className={cn('h-3.5 w-3.5', t.id !== tenant?.id && 'invisible')} />
              <span className="truncate">{t.name}</span>
            </DropdownMenuItem>
          ))}
        {user.tenants.length > 1 && <DropdownMenuSeparator />}
        <DropdownMenuItem onSelect={() => void signOut()} className="gap-2">
          <LogOut className="h-3.5 w-3.5" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
