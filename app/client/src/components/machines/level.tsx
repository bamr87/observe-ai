import { AlertTriangle, CheckCircle2, CircleDashed, OctagonAlert } from 'lucide-react'
import type { Level, Severity } from '@/lib/machines-api'
import { cn } from '@/lib/utils'

const LOOK = {
  fine: { icon: CheckCircle2, color: 'text-green-600 dark:text-green-500' },
  look: { icon: AlertTriangle, color: 'text-amber-600 dark:text-amber-400' },
  act: { icon: OctagonAlert, color: 'text-red-600 dark:text-red-400' },
  away: { icon: CircleDashed, color: 'text-muted-foreground' },
}
type Look = keyof typeof LOOK

export const ofLevel = (level: Level): Look => (['fine', 'look', 'act'] as const)[level]
export const ofSeverity = (s: Severity): Look =>
  s === 'critical' || s === 'high' ? 'act' : s === 'warn' ? 'look' : 'fine'

/** A state by shape and colour. The word belongs beside it, or in `label`. */
export function Mark({
  look,
  label,
  className,
}: {
  look: Look
  label?: string
  className?: string
}) {
  const { icon: Icon, color } = LOOK[look]
  return (
    <Icon
      className={cn('h-4 w-4 shrink-0', color, className)}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
    />
  )
}

export const barColor: Record<Level, string> = {
  0: 'bg-foreground/60',
  1: 'bg-amber-500',
  2: 'bg-red-500',
}
