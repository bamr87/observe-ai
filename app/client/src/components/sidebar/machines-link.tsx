import { Server } from 'lucide-react'
import { useMachines } from '@/components/machines/machines-page'
import { cn } from '@/lib/utils'
import { useUIStore } from '@/stores/ui-store'

/** The way to the machines, with how many serious alerts wait there. */
export function MachinesLink({ collapsed }: { collapsed: boolean }) {
  const { data } = useMachines()
  const open = useUIStore((s) => s.openMachines)
  const here = useUIStore((s) => s.machinesPage !== null)
  const serious = (data ?? []).reduce((n, m) => n + m.openAlerts.high + m.openAlerts.critical, 0)
  const away = (data ?? []).filter((m) => !m.online).length
  const says = [serious && `${serious} serious alerts`, away && `${away} not reporting`]
    .filter(Boolean)
    .join(', ')
  return (
    <button
      onClick={() => open('')}
      aria-label={says ? `Machines: ${says}` : 'Machines'}
      aria-current={here ? 'page' : undefined}
      title={says || 'Machines'}
      className={cn(
        'relative flex cursor-pointer items-center rounded-md text-sm hover:bg-sidebar-accent focus-visible:outline-2',
        collapsed ? 'mx-auto my-1 h-7 w-7 justify-center' : 'mx-2 my-1 h-8 gap-2 px-2',
        here && 'bg-accent text-accent-foreground',
      )}
    >
      <Server className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      {!collapsed && <span>Machines</span>}
      {serious > 0 && (
        <span
          className={cn(
            'rounded-full bg-red-600 text-white tabular-nums',
            collapsed
              ? 'absolute top-0.5 right-0.5 h-2 w-2'
              : 'ml-auto min-w-5 px-1.5 text-center text-xs',
          )}
        >
          {!collapsed && serious}
        </span>
      )}
    </button>
  )
}
