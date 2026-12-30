import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  groupAlerts,
  machinesApi,
  stateWord,
  verbsFor,
  type Job,
  type MachineAlert,
  type MachineDetail,
} from '@/lib/machines-api'
import { useUIStore } from '@/stores/ui-store'
import { renderWithProviders } from '@/test/test-utils'

const tenant = vi.hoisted(() => ({ rights: [] as string[] }))
vi.mock('@/lib/tenant', async (original) => ({
  ...(await original<typeof import('@/lib/tenant')>()),
  may: (right: string) => tenant.rights.includes(right),
}))

import { MachinesPage } from './machines-page'

const job = (over: Partial<Job>): Job => ({
  id: 'user:shop.service',
  kind: 'service',
  name: 'shop.service',
  description: 'The shop',
  group: '',
  state: 'active',
  sub: 'running',
  result: 'success',
  exit: 0,
  type: 'simple',
  since: Date.now() - 7_200_000,
  restarts: 0,
  mem: 1024,
  cpu: 0.5,
  timer: '',
  next: null,
  last: null,
  level: 0,
  can: [],
  ...over,
})

const alert = (over: Partial<MachineAlert>): MachineAlert => ({
  id: 1,
  at: Date.now() - 60_000,
  severity: 'warn',
  source: 'rule',
  rule: 'disk-full',
  category: 'disk',
  fp: 'abc',
  key: '/home',
  title: '/home is 96% full',
  acked: false,
  detail: {},
  ...over,
})

const machine = (over: Partial<MachineDetail> = {}): MachineDetail => ({
  name: 'web-1',
  online: true,
  lastSeen: Date.now(),
  level: 1,
  errors: [],
  facts: {
    description: 'The web server',
    os: 'Debian 13',
    kernel: '6.12',
    cpus: 8,
    uptime: 90_000,
    load: [1, 2, 3],
  },
  openAlerts: { info: 0, warn: 1, high: 2, critical: 1 },
  resources: [
    {
      kind: 'swap',
      name: 'Swap',
      pct: 95,
      used: 95,
      total: 100,
      level: 2,
      note: '',
      temp: null,
      power: null,
    },
  ],
  checks: [
    { check: 'cpu', level: 0, text: 'calm' },
    { check: 'units', level: 2, text: '1 failed' },
  ],
  jobs: [
    job({ can: ['restart', 'stop'] }),
    job({ id: 'user:shop-backup.service', name: 'shop-backup.service', type: 'oneshot' }),
    job({ id: 'container:db', kind: 'container', name: 'db', state: 'running', sub: 'Up 2 hours' }),
  ],
  alertVerbs: ['mute', 'unmute', 'judge'],
  requests: [],
  ...over,
})

let current: MachineDetail
beforeEach(() => {
  current = machine()
  tenant.rights = []
  vi.spyOn(machinesApi, 'list').mockImplementation(async () => [current])
  vi.spyOn(machinesApi, 'get').mockImplementation(async () => current)
  vi.spyOn(machinesApi, 'alerts').mockResolvedValue({ alerts: [], more: false })
})
afterEach(() => {
  vi.restoreAllMocks()
  window.location.hash = ''
})

describe('words', () => {
  it('counts the same trouble as one problem, worst first', () => {
    const groups = groupAlerts([
      alert({ id: 1, at: 100 }),
      alert({ id: 2, at: 300, severity: 'high' }),
      alert({ id: 3, at: 200, rule: '', fp: 'zz', title: 'odd line' }),
      alert({ id: 4, at: 50, key: '/', severity: 'critical' }),
    ])
    expect(groups.map((g) => [g.severity, g.ids])).toEqual([
      ['critical', [4]],
      ['high', [2, 1]],
      ['warn', [3]],
    ])
    expect(groups[1].first).toBe(100)
  })

  it('names the state of a job', () => {
    const ctr = { kind: 'container', state: 'exited', sub: 'Exited' } as const
    expect(stateWord(job({}))).toBe('running')
    expect(stateWord(job({ state: 'failed', exit: 3 }))).toBe('failed (exit 3)')
    expect(stateWord(job({ state: 'inactive' }))).toBe('stopped')
    expect(stateWord(job({ state: 'inactive', type: 'oneshot' }))).toBe('idle')
    expect(stateWord(job({ ...ctr, exit: 143 }))).toBe('stopped')
    expect(stateWord(job({ ...ctr, exit: 1, level: 2 }))).toBe('failed (exit 1)')
    expect(stateWord(job({ ...ctr, state: 'running', sub: 'Up (unhealthy)' }))).toBe('unhealthy')
  })

  it('offers only what makes sense now, of what the machine allows', () => {
    const can: Job['can'] = ['start', 'stop', 'restart']
    expect(verbsFor(job({ can }))).toEqual(['stop', 'restart'])
    expect(verbsFor(job({ can, state: 'failed' }))).toEqual(['start'])
    expect(verbsFor(job({ can: ['restart'], state: 'failed' }))).toEqual([])
    expect(verbsFor(job({ can: ['start'], type: 'oneshot', state: 'inactive' }))).toEqual(['start'])
  })
})

describe('machines', () => {
  it('explains how to add the first one', async () => {
    vi.mocked(machinesApi.list).mockResolvedValue([])
    renderWithProviders(<MachinesPage name="" />)
    expect(await screen.findByText('No machine reports yet')).toBeTruthy()
  })

  it('lists them and opens one', async () => {
    renderWithProviders(<MachinesPage name="" />)
    const row = await screen.findByRole('button', { name: /web-1/ })
    expect(row.textContent).toContain('3 serious alerts open')
    const before = window.history.length
    fireEvent.click(row)
    expect(window.location.hash).toBe('#/~machines/web-1')
    expect(window.history.length).toBe(before + 1)
    expect(useUIStore.getState().machinesPage).toBe('web-1')
  })

  it('shows what is not fine, and offers a viewer nothing to press', async () => {
    current = machine({ alertVerbs: ['mute'] })
    vi.mocked(machinesApi.alerts).mockResolvedValue({ alerts: [alert({})], more: false })
    renderWithProviders(<MachinesPage name="web-1" />)
    expect(await screen.findByText('1 failed')).toBeTruthy()
    expect(screen.queryByText('calm')).toBeNull()
    expect(await screen.findByText('/home is 96% full')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Restart|Stop|Acknowledge$|Mute/ })).toBeNull()
  })

  it('asks before it restarts, then sends it', async () => {
    tenant.rights = ['manage']
    const send = vi.spyOn(machinesApi, 'job').mockResolvedValue({ request: {} as never })
    renderWithProviders(<MachinesPage name="web-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Restart shop.service' }))
    expect(send).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restart' }))
    await waitFor(() => expect(send).toHaveBeenCalledWith('web-1', 'restart', 'user:shop.service'))
  })

  it('shows a request under way in place of the buttons', async () => {
    tenant.rights = ['manage']
    const request = { id: 1, verb: 'restart', target: 'user:shop.service', by: 'Kim' }
    current = machine({
      requests: [{ ...request, askedAt: Date.now(), state: 'sent', doneAt: null, message: '' }],
    })
    renderWithProviders(<MachinesPage name="web-1" />)
    expect(await screen.findByText('restart asked')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Restart shop.service' })).toBeNull()
    expect(screen.getByText(/under way, Kim/)).toBeTruthy()
  })

  it('offers nothing to a machine that is away', async () => {
    tenant.rights = ['manage', 'delete']
    current = machine({ online: false, lastSeen: Date.now() - 3_600_000 })
    renderWithProviders(<MachinesPage name="web-1" />)
    expect(await screen.findByText('Last heard 1 h ago')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Restart shop.service' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Forget this machine' })).toBeTruthy()
  })

  it('acknowledges the whole problem and can mute it', async () => {
    tenant.rights = ['write']
    vi.mocked(machinesApi.alerts).mockResolvedValue({
      alerts: [alert({ id: 7 }), alert({ id: 5, at: 5 })],
      more: false,
    })
    const ack = vi.spyOn(machinesApi, 'acknowledge').mockResolvedValue({ acknowledged: 2 })
    const pattern = vi.spyOn(machinesApi, 'pattern').mockResolvedValue({})
    renderWithProviders(<MachinesPage name="web-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Acknowledge' }))
    await waitFor(() => expect(ack).toHaveBeenCalledWith('web-1', [7, 5]))
    fireEvent.click(screen.getByRole('button', { name: /96% full/ }))
    const mute = await screen.findByRole('button', { name: 'Mute for 30 days' })
    await waitFor(() => expect((mute as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(mute)
    await waitFor(() => expect(pattern).toHaveBeenCalledWith('web-1', 'abc', 'mute', { days: 30 }))
  })

  it('keeps a long list of problems short until asked', async () => {
    vi.mocked(machinesApi.alerts).mockResolvedValue({
      alerts: Array.from({ length: 12 }, (_, i) =>
        alert({ id: i, key: `/${i}`, title: `disk ${i}` }),
      ),
      more: false,
    })
    renderWithProviders(<MachinesPage name="web-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show all 12 problems' }))
    expect(screen.getAllByText(/^disk \d+$/)).toHaveLength(12)
  })
})

describe('address', () => {
  it('leaves the machines for any other page, home included', () => {
    act(() => useUIStore.getState().openMachines(''))
    expect(window.location.hash).toBe('#/~machines')
    act(() => useUIStore.getState().setSelectedProject(null))
    expect(window.location.hash).toBe('#/')
    expect(useUIStore.getState().machinesPage).toBeNull()
  })

  it('follows the back button, and survives a name that needs escaping', () => {
    act(() => {
      window.location.hash = '#/~machines/my%20box'
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(useUIStore.getState().machinesPage).toBe('my box')
  })
})
