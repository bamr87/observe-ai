import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { cleanup, screen, fireEvent } from '@testing-library/react'
import { renderWithProviders } from '@/test/test-utils'
import { useUIStore } from '@/stores/ui-store'
import { ConstellationView } from './constellation-view'
import type { RecentSession } from '@/types'

import { useExplorer } from '../../explorer'
let dataset: { data: RecentSession[]; isLoading: boolean } = { data: [], isLoading: false }
function session(id: string, over: Partial<RecentSession> = {}): RecentSession {
  return {
    id,
    projectId: 1,
    projectSlug: 'alpha',
    projectName: 'alpha',
    slug: id,
    status: 'active',
    startedAt: 0,
    stoppedAt: null,
    metadata: null,
    lastActivity: Date.now(),
    agentClasses: ['ClaudeCode'],
    eventCount: 100,
    agentCount: 3,
    ...over,
  }
}

const props = {
  get sessions() {
    return dataset.data
  },
  explorer: { volumes: new Map<string, number>(), index: new Map(), error: false },
  isLoading: false,
  onOpenSession: () => {},
}

beforeEach(() => {
  useExplorer.setState({ rail: false })
  localStorage.setItem('observe-ai-constellation-collapsed', '0')
})
afterEach(() => {
  cleanup()
  useExplorer.setState(useExplorer.getInitialState())
  localStorage.clear()
  useUIStore.getState().clearPreviewSession()
  dataset = { data: [], isLoading: false }
})

describe('ConstellationView', () => {
  it('mounts and renders a star + well label per session/project without throwing', () => {
    dataset = {
      data: [
        session('swift-otter'),
        session('calm-harbor', { projectName: 'beta', projectId: 2, projectSlug: 'beta' }),
      ],
      isLoading: false,
    }
    renderWithProviders(<ConstellationView {...props} />)
    expect(screen.getByText('swift-otter')).toBeTruthy()
    expect(screen.getByText('calm-harbor')).toBeTruthy()
    expect(screen.getByText('alpha')).toBeTruthy() // well label
    expect(screen.getByText('beta')).toBeTruthy()
    expect(screen.getByText('Deep Space')).toBeTruthy() // palette control
  })

  it('shows names in the tooltip as text, whatever they contain', () => {
    const name = '<meta http-equiv="refresh" content="0;url=//evil.example">'
    dataset = { data: [session('s1', { slug: name, projectName: name })], isLoading: false }
    const { container } = renderWithProviders(<ConstellationView {...props} />)
    const star = [...container.querySelectorAll('g')].filter((g) => {
      fireEvent.mouseEnter(g)
      fireEvent.mouseMove(g)
      return container.querySelector('.cst-tt-slug')
    })
    expect(star.length).toBeGreaterThan(0)
    expect(container.querySelector('.cst-tt-slug')?.textContent).toBe(name)
    expect(container.querySelector('.cst-tt-row b')?.textContent).toBe(name)
    expect(container.querySelector('meta')).toBeNull()
  })

  it('supports keyboard preview and pause while exploring', () => {
    dataset.data = [session('hello')]
    renderWithProviders(<ConstellationView {...props} />)
    fireEvent.click(screen.getByLabelText('Pause motion'))
    expect(screen.getByLabelText('Resume motion')).toBeTruthy()
    fireEvent.keyDown(screen.getByLabelText('Preview hello in alpha'), { key: 'Enter' })
    expect(useUIStore.getState().previewSessionId).toBe('hello')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(useUIStore.getState().previewSessionId).toBeNull()
  })

  it('runs its animation frame without error', () => {
    dataset = { data: [session('a')], isLoading: false }
    let fired = false
    const raf = vi
      .spyOn(globalThis, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        if (!fired) {
          fired = true
          cb(0)
        }
        return 0
      })
    expect(() => renderWithProviders(<ConstellationView {...props} />)).not.toThrow()
    raf.mockRestore()
  })

  it('renders inline sliders and collapses the controls to a gear', () => {
    dataset = { data: [session('a')], isLoading: false }
    renderWithProviders(<ConstellationView {...props} />)
    // sliders present
    expect(screen.getByText('window')).toBeTruthy()
    expect(screen.getByText('zoom')).toBeTruthy()
    expect(screen.getByText('decay τ')).toBeTruthy()
    expect(screen.getByText('Deep Space')).toBeTruthy() // palette visible while expanded

    fireEvent.click(screen.getByLabelText('Hide controls'))
    expect(screen.queryByText('Deep Space')).toBeNull() // body collapsed
    expect(screen.getByLabelText('Show controls')).toBeTruthy() // gear remains

    fireEvent.click(screen.getByLabelText('Show controls'))
    expect(screen.getByText('Deep Space')).toBeTruthy() // expanded again
  })

  it('sets the sidebar preview on focus and clears it on background click', () => {
    dataset = { data: [session('swift-otter', { projectId: 7 })], isLoading: false }
    const { container } = renderWithProviders(<ConstellationView {...props} />)
    expect(useUIStore.getState().previewSessionId).toBeNull()

    const star = screen.getByText('swift-otter').closest('g.cst-star')!
    fireEvent.click(star)
    expect(useUIStore.getState().previewSessionId).toBe('swift-otter')
    expect(useUIStore.getState().previewProjectId).toBe(7)

    fireEvent.click(container.querySelector('svg')!)
    expect(useUIStore.getState().previewSessionId).toBeNull()
  })
})
