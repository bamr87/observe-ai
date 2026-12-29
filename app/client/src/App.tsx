import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ThemeProvider } from '@/components/theme-provider'
import { Sidebar } from '@/components/sidebar/sidebar'
import { MainPanel } from '@/components/main-panel/main-panel'
import { SessionEditModal } from '@/components/settings/session-modal'
import { useWebSocket } from '@/hooks/use-websocket'
import { useRouteSync } from '@/hooks/use-route-sync'
import { useUIStore } from '@/stores/ui-store'
import { CreateTenant } from '@/components/settings/tenants-tab'
import { currentTenant, switchTenant } from '@/lib/tenant'
import { useNotificationsController } from '@/components/sidebar/notification-indicator'

/** A new server has no tenant until its operator makes the first one. */
function FirstTenant() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
      <div className="w-full max-w-lg space-y-5">
        <div>
          <h1 className="text-xl font-semibold">Create the first tenant</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            A tenant is one team or customer. Its events, users and tokens are kept apart from every
            other tenant&apos;s.
          </p>
        </div>
        <CreateTenant onCreated={(t) => switchTenant(t.id)} />
      </div>
    </main>
  )
}

export function App() {
  return <ThemeProvider>{currentTenant() ? <Dashboard /> : <FirstTenant />}</ThemeProvider>
}

function Dashboard() {
  const selectedSessionId = useUIStore((s) => s.selectedSessionId)
  const { connected } = useWebSocket(selectedSessionId)
  useRouteSync()
  useNotificationsController()

  // When the user navigates away from a session, immediately drop the previous
  // session's events / agents from React Query's cache. Without this, the
  // potentially large events array (10s of MB for big sessions) would sit in
  // memory until the default gcTime expires, and rapid session switching
  // could accumulate multiple full sessions in memory.
  const queryClient = useQueryClient()
  const prevSessionIdRef = useRef<string | null>(selectedSessionId)
  useEffect(() => {
    const prev = prevSessionIdRef.current
    if (prev && prev !== selectedSessionId) {
      queryClient.removeQueries({ queryKey: ['events', prev] })
      queryClient.removeQueries({ queryKey: ['agents', prev] })
    }
    prevSessionIdRef.current = selectedSessionId
  }, [selectedSessionId, queryClient])

  return (
    <>
      <div className="flex h-screen overflow-hidden bg-background text-foreground">
        <Sidebar connected={connected} />
        <MainPanel />
      </div>
      <SessionEditModal />
    </>
  )
}
