import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@/test/test-utils'
import type { RecentSession } from '@/types'
import { useUIStore } from '@/stores/ui-store'
import { bucketTimes, Highlight } from './activity'
import { DashboardHost } from './dashboard-host'
import { indexActivity, selectSessions, series, useExplorer, type Activity } from './explorer'

const session = (
  id: string,
  projectId: number | null,
  agent: string,
  eventCount: number,
): RecentSession => ({
  id,
  projectId,
  projectName: projectId ? 'Website' : null,
  projectSlug: projectId ? 'site' : null,
  agentClasses: [agent],
  eventCount,
  startedAt: 1000,
  lastActivity: 1000,
  status: 'ended',
  stoppedAt: 1000,
  metadata: null,
  slug: 'Demo ' + id,
})
const rows = [session('a', 1, 'codex', 20), session('b', null, 'ollama', 120)]
const activity: Activity = {
  start: 0,
  step: 1000,
  bins: 24,
  limit: 1000,
  rows: [
    { sessionId: 'a', bucket: 0, events: 2, tools: 1, prompts: 1, failures: 0 },
    { sessionId: 'b', bucket: 23, events: 1, tools: 0, prompts: 0, failures: 1 },
  ],
}
vi.mock('@/lib/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenant')>()),
  apiFetch: async () => Response.json(activity),
}))
vi.mock('@/hooks/use-windowed-sessions', () => ({
  useWindowedSessions: () => ({ data: rows, isLoading: false }),
}))
afterEach(() => {
  cleanup()
  useExplorer.setState(useExplorer.getInitialState())
  useUIStore.setState({ dashboardThemeId: 'constellation' })
})

describe('Session explorer', () => {
  it('filters across fields, by provider and by outstanding notifications', () => {
    const state = useExplorer.getInitialState()
    const select = (q: Partial<typeof state>) =>
      selectSessions(
        rows,
        { ...state, ...q },
        new Set(['a']),
        new Map([
          ['a', 2],
          ['b', 1],
        ]),
      ).map((s) => s.id)
    expect(select({ search: 'webSITE demo cOdeX' })).toEqual(['a'])
    expect(select({ project: 'unassigned', agent: 'ollama' })).toEqual(['b'])
    expect(select({ status: 'attention' })).toEqual(['a'])
    expect(select({ sort: 'volume' })).toEqual(['a', 'b'])
    expect(select({ sort: 'events' })).toEqual(['b', 'a'])
    expect(select({ sort: 'events', desc: false })).toEqual(['a', 'b'])
    expect(rows[0].id).toBe('a')
  })
  it('preserves the time domain when a metric or session is absent', () => {
    const index = indexActivity(activity)
    const cells = series(index, rows, 'events', 24)
    expect(cells.length).toBe(24)
    expect(cells[0]).toBe(2)
    expect(cells[23]).toBe(1)
    expect(series(index, [rows[0]], 'failures', 24).every((n) => n === 0)).toBe(true)
  })
  it('navigates filtered events in either order and includes exact endpoints', () => {
    expect(bucketTimes([23, 0, 23, 7]).first[23]).toBe(0)
    expect(bucketTimes([23, 0, 23, 7]).cells[23]).toBe(2)
    expect(bucketTimes([24, 0, 25]).first[12]).toBe(0)
    expect(bucketTimes([0, 0]).cells[0]).toBe(2)
  })
  it('highlights literal special characters and preserves text', () => {
    const { container } = renderWithProviders(<Highlight query="[a+] <b>" text="A [A+] <b>" />)
    expect(container.querySelectorAll('mark')).toHaveLength(2)
    expect(container.querySelector('b')).toBeNull()
    expect(container.textContent).toBe('A [A+] <b>')
  })
  it('keeps controls in an empty window and carries search from stars to the map', async () => {
    const { container } = renderWithProviders(<DashboardHost />)
    const input = screen.getByLabelText('Search sessions')
    fireEvent.change(input, { target: { value: 'missing' } })
    expect(screen.getByText(/No matches/)).toBeTruthy()
    expect(screen.getByLabelText('Activity window')).toBeTruthy()
    fireEvent.change(input, { target: { value: 'codex' } })
    expect(container.querySelectorAll('.cst-star')).toHaveLength(1)
    fireEvent.click(screen.getByText('Heat map'))
    await screen.findByText('All matches')
    expect(container.querySelectorAll('.ex-lane:not(.ex-sum) button:enabled')).toHaveLength(1)
    fireEvent.click(container.querySelector('.ex-sum button:enabled')!)
    expect(container.querySelectorAll('.ex-match')).toHaveLength(1)
    fireEvent.click(screen.getByText('Resume live'))
    expect(container.querySelector('.ex-match')).toBeNull()
  })
})
