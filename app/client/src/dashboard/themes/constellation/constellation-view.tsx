import { tenantStorage } from '@/lib/tenant'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useUIStore } from '@/stores/ui-store'
import { useNotificationStore } from '@/components/sidebar/notification-indicator'
import { useExplorer, setWindow, agentsOf, dateText } from '../../explorer'
import { RankedSessions } from './ranked-sessions'
import type { DashboardThemeProps } from '../../types'
import type { RecentSession } from '@/types'
import {
  radius,
  heat,
  packProjects,
  stepSimulation,
  type SimNode,
  type Well,
  type Bounds,
} from './physics'
import { PALETTES, parseColor, resolvePaletteId, tempColor, type RGB } from './palettes'
import { DrillIn } from './drill-in'
import {
  ZOOM_MIN_VIEW,
  ZOOM_MAX_VIEW,
  DEFAULT_VIEW_H,
  windowPosToMs,
  windowMsToPos,
  zoomPosToViewH,
  viewHToZoomPos,
  zoomPercent,
  fmtDuration,
} from './scale'
import { Settings, Maximize, Minus, Plus, Pause, Play, Tags, PanelRight } from 'lucide-react'
import './constellation.css'

const PALETTE_STORAGE_KEY = 'observe-ai-constellation-palette'
const COLLAPSED_STORAGE_KEY = 'observe-ai-constellation-collapsed'
const DRAG_THRESH = 6 // px of movement before a press counts as a pan, not a click
const BOUNDS_PAD = 140 // world-unit margin around content (star clamp + pan overscroll)
const SMALL_WELL_R = 88 // wells below this only label on hover
const DRILL_VIEW_H = 520 // world height when drilled into a session
// Well size reflects activity across the *window*, so it uses a much longer
// half-life than the star glow's τ (which is a live, seconds-scale signal).
// A project touched an hour ago should still read as "big", not collapse to
// the floor. ~4h gives a smooth falloff over the 24h window.
const WELL_TAU_SEC = 4 * 60 * 60

interface NodeMeta {
  id: string
  slug: string
  projectKey: string
  projectName: string
  baseR: number
  orbitDots: number
  lastActivity: number
  session: RecentSession
  intensity: number | undefined
}

interface NodeEls {
  g: SVGGElement
  core: SVGCircleElement | null
  glow: SVGCircleElement | null
  pulseWrap: SVGGElement | null
  label: SVGTextElement | null
}

interface Cam {
  cx: number
  cy: number
  w: number
  h: number
}

function projectKeyOf(s: RecentSession): string {
  return s.projectId != null ? `p${s.projectId}` : 'unassigned'
}

const clampNum = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v)

function camViewBox(c: Cam): [number, number, number, number] {
  return [c.cx - c.w / 2, c.cy - c.h / 2, c.w, c.h]
}

function clampCam(cam: Cam, b: Bounds): Cam {
  const pad = BOUNDS_PAD
  const worldW = b.maxX + pad - (b.minX - pad)
  const worldH = b.maxY + pad - (b.minY - pad)
  const cx =
    cam.w >= worldW
      ? (b.minX + b.maxX) / 2
      : clampNum(cam.cx, b.minX - pad + cam.w / 2, b.maxX + pad - cam.w / 2)
  const cy =
    cam.h >= worldH
      ? (b.minY + b.maxY) / 2
      : clampNum(cam.cy, b.minY - pad + cam.h / 2, b.maxY + pad - cam.h / 2)
  return { cx, cy, w: cam.w, h: cam.h }
}

// Native palette RGBs as a safe default until the first getComputedStyle read.
const DEFAULT_RGB = { cool: [91, 107, 130], warm: [250, 204, 21], hot: [249, 115, 22] } as {
  cool: RGB
  warm: RGB
  hot: RGB
}

export function ConstellationView(props: DashboardThemeProps) {
  const { sessions, onOpenSession, explorer } = props
  const { windowMs, rail, color, labels } = useExplorer()
  const [hovered, point] = useState<string | null>(null)
  const [paused, pause] = useState(
    () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
  )
  const [fitMode, setFitMode] = useState(true)
  const { search, agent, status, project } = useExplorer()
  useEffect(() => {
    setFitMode(true)
  }, [search, agent, status, project, windowMs])
  const volume = explorer.activity && color === 'volume'
  const peak = Math.max(1, ...sessions.map((s) => explorer.volumes.get(s.id) ?? 0))
  const highlight = hovered ? sessions.find((s) => s.id === hovered) : undefined
  const hoverProject = highlight ? projectKeyOf(highlight) : null
  const containerRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const drillLayerRef = useRef<SVGGElement>(null)
  const tooltipRef = useRef<HTMLDivElement>(null)

  const [paletteId, setPaletteId] = useState(() =>
    resolvePaletteId(tenantStorage.getItem(PALETTE_STORAGE_KEY)),
  )
  const [reduced, setReduced] = useState(false)
  const [tau, setTau] = useState(90)
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const [viewH, setViewH] = useState(DEFAULT_VIEW_H)
  const [collapsed, setCollapsed] = useState(
    () => tenantStorage.getItem(COLLAPSED_STORAGE_KEY) !== '0',
  )

  // Attention flags from the global notification store (pending && !dismissed).
  const pending = useNotificationStore((s) => s.pending)
  const dismissed = useNotificationStore((s) => s.dismissed)
  const flaggedSet = useMemo(() => {
    const set = new Set<string>()
    for (const id of pending.keys()) if (!dismissed.has(id)) set.add(id)
    return set
  }, [pending, dismissed])

  const nodes = useMemo<NodeMeta[]>(
    () =>
      sessions.map((s) => ({
        id: s.id,
        slug: s.slug || s.id.slice(0, 8),
        projectKey: projectKeyOf(s),
        projectName:
          s.projectName || (s.projectId == null ? 'Unassigned' : `project ${s.projectId}`),
        baseR: radius(s.eventCount),
        orbitDots: Math.min(Math.max((s.agentCount ?? 1) - 1, 0), 6),
        lastActivity: s.lastActivity,
        session: s,
        intensity: volume
          ? Math.log1p(explorer.volumes.get(s.id) ?? 0) / Math.log1p(peak)
          : undefined,
      })),
    [sessions, volume, explorer.volumes, peak],
  )

  // Pack project wells, sized by aggregate recency heat (busiest = biggest,
  // centred). Recomputed when the session set changes (which happens on each
  // WS-driven refetch), so sizes track real activity; CSS transitions smooth it.
  const {
    wells,
    bounds: worldBounds,
    wellNames,
  } = useMemo(() => {
    const now = Date.now()
    const byProject = new Map<
      string,
      { name: string; score: number; count: number; sumR: number }
    >()
    for (const s of sessions) {
      const key = projectKeyOf(s)
      const e = byProject.get(key) ?? {
        name: s.projectName || (s.projectId == null ? 'Unassigned' : `project ${s.projectId}`),
        score: 0,
        count: 0,
        sumR: 0,
      }
      e.score += heat(s.lastActivity, now, WELL_TAU_SEC)
      e.count += 1
      e.sumR += radius(s.eventCount)
      byProject.set(key, e)
    }
    const items = [...byProject.entries()].map(([key, e]) => ({
      key,
      score: e.score,
      // containment floor: enough room for the project's stars to orbit.
      containR: Math.max(60, 30 + 9 * Math.sqrt(e.count) + e.sumR / Math.max(1, e.count)),
    }))
    const packed = packProjects(items)
    const names = new Map<string, string>()
    for (const [key, e] of byProject) names.set(key, e.name)
    return { wells: packed.wells, bounds: packed.bounds, wellNames: names }
  }, [sessions])

  // ---- imperative state shared with the animation loop (no re-render) ----
  const simRef = useRef(new Map<string, SimNode>())
  const elRef = useRef(new Map<string, NodeEls>())
  const nodesRef = useRef<NodeMeta[]>([])
  const simListRef = useRef<SimNode[]>([])
  const orbitIdsRef = useRef(new Set<string>())
  const wellByKeyRef = useRef(new Map<string, Well>())
  const flaggedRef = useRef(flaggedSet)
  const focusedRef = useRef<string | null>(null)
  const paletteRgbRef = useRef(DEFAULT_RGB)
  const tauRef = useRef(tau)
  const viewHRef = useRef(viewH)

  // camera / pan
  const containerSizeRef = useRef({ w: 1, h: 1 })
  const worldBoundsRef = useRef<Bounds>(worldBounds)
  const paddedBoundsRef = useRef<Bounds>(worldBounds)
  const camRef = useRef<Cam>({ cx: 0, cy: 0, w: DEFAULT_VIEW_H * 1.6, h: viewH })
  const camInitedRef = useRef(false)
  const viewRef = useRef<[number, number, number, number]>([
    -DEFAULT_VIEW_H * 0.8,
    -viewH / 2,
    DEFAULT_VIEW_H * 1.6,
    viewH,
  ])
  const drillBoxRef = useRef<[number, number, number, number] | null>(null)
  const draggingRef = useRef(false)
  const movedRef = useRef(false)
  const capturedRef = useRef(false)
  const panStartRef = useRef({ x: 0, y: 0, cx: 0, cy: 0 })

  useEffect(() => {
    flaggedRef.current = flaggedSet
  }, [flaggedSet])
  useEffect(() => {
    tauRef.current = tau
  }, [tau])
  useEffect(() => {
    focusedRef.current = focusedId
  }, [focusedId])

  const camSize = useCallback((): { w: number; h: number } => {
    const { w, h } = containerSizeRef.current
    const aspect = w && h ? w / h : 16 / 9
    const vh = viewHRef.current
    return { w: vh * aspect, h: vh }
  }, [])

  // Zoom: resize the camera when the zoom slider changes (the loop eases the
  // viewBox toward it, so zoom animates smoothly).
  // NOT gated on camInited — a window change clears that flag to force a
  // recenter, and gating here would silently swallow zoom in that interval.
  // Resizing camRef is always safe: the loop follows it, and the pending
  // recenter re-derives its size from camSize() (this viewH).
  useEffect(() => {
    viewHRef.current = viewH

    camRef.current = clampCam({ ...camRef.current, ...camSize() }, worldBoundsRef.current)
  }, [viewH, camSize])

  const fit = useCallback(
    (b: Bounds) => {
      const { w, h } = containerSizeRef.current
      if (!w || !h || b.maxX === b.minX) return
      const height = Math.max(b.maxY - b.minY + 230, ((b.maxX - b.minX + 230) * h) / w)
      const next = Math.max(540, height * 1.07)
      setViewH(next)
      viewHRef.current = next
      camRef.current = { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, ...camSize() }
    },
    [camSize],
  )
  const zoom = useCallback((value: number, x = 0, y = 0) => {
    const c = camRef.current
    const h = clampNum(value, ZOOM_MIN_VIEW, Math.max(ZOOM_MAX_VIEW, c.h))
    const w = (c.w * h) / c.h
    camRef.current = clampCam(
      { w, h, cx: c.cx + (c.w - w) * x, cy: c.cy + (c.h - h) * y },
      worldBoundsRef.current,
    )
    setFitMode(false)
    setViewH(h)
  }, [])
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const wheel = (e: WheelEvent) => {
      if (focusedRef.current || e.ctrlKey || e.metaKey) return
      e.preventDefault()
      const b = svg.getBoundingClientRect()
      zoom(
        camRef.current.h *
          Math.exp(clampNum(e.deltaY * (e.deltaMode ? 16 : 1) * 0.0016, -0.4, 0.4)),
        (e.clientX - b.left) / b.width - 0.5,
        (e.clientY - b.top) / b.height - 0.5,
      )
    }
    svg.addEventListener('wheel', wheel, { passive: false })
    return () => svg.removeEventListener('wheel', wheel)
  }, [zoom])

  // Measure the container for px↔world conversion and camera aspect.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const measure = () => {
      containerSizeRef.current = { w: el.clientWidth, h: el.clientHeight }
      camRef.current = clampCam({ ...camRef.current, ...camSize() }, worldBoundsRef.current)
      if (fitMode) fit(worldBoundsRef.current)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [fitMode, fit, camSize])

  // Keep sim ↔ node list in sync; spawn new stars near their well centre.
  useEffect(() => {
    const wellByKey = new Map(wells.map((w) => [w.key, w]))
    const previous = wellByKeyRef.current
    wellByKeyRef.current = wellByKey
    const sim = simRef.current
    const live = new Set(nodes.map((n) => n.id))
    for (const id of [...sim.keys()]) if (!live.has(id)) sim.delete(id)
    const ranks = new Map<string, number>()
    const projectSize = new Map<string, number>()
    for (const n of nodes) projectSize.set(n.projectKey, (projectSize.get(n.projectKey) ?? 0) + 1)
    for (const n of [...nodes].sort((a, b) => a.id.localeCompare(b.id))) {
      const rank = ranks.get(n.projectKey) ?? 0
      ranks.set(n.projectKey, rank + 1)
      const count = projectSize.get(n.projectKey) ?? 1
      const fraction = count === 1 ? 0 : Math.sqrt((rank + 0.5) / count)
      const angle = 2.399963 * rank
      const w = wellByKey.get(n.projectKey)
      const existing = sim.get(n.id)
      // A spread-out initial layout also works when motion is disabled.
      const old = previous.get(n.projectKey)
      if (
        !existing ||
        existing.projectKey !== n.projectKey ||
        (paused && (!old || !w || Math.hypot(old.cx - w.cx, old.cy - w.cy) > 5))
      ) {
        sim.set(n.id, {
          id: n.id,
          x: (w?.cx ?? 0) + Math.cos(angle) * fraction * (w?.r ?? 60) * 0.82,
          y: (w?.cy ?? 0) + Math.sin(angle) * fraction * (w?.r ?? 60) * 0.82,
          radialFraction: fraction,
          vx: 0,
          vy: 0,
          projectKey: n.projectKey,
          baseR: n.baseR,
          heat: 0,
          attention: false,
        })
      } else {
        const s = sim.get(n.id)!
        s.projectKey = n.projectKey
        s.baseR = n.baseR
        s.radialFraction = fraction
      }
    }
    nodesRef.current = nodes
    simListRef.current = nodes.map((n) => sim.get(n.id)!).filter(Boolean)
    orbitIdsRef.current = new Set(nodes.filter((n) => n.orbitDots > 0).map((n) => n.id))
  }, [nodes, wells, paused])

  // Update world bounds + camera on layout changes; center on the busiest well once.
  useEffect(() => {
    worldBoundsRef.current = worldBounds
    paddedBoundsRef.current = {
      minX: worldBounds.minX - BOUNDS_PAD,
      minY: worldBounds.minY - BOUNDS_PAD,
      maxX: worldBounds.maxX + BOUNDS_PAD,
      maxY: worldBounds.maxY + BOUNDS_PAD,
    }
    if (!wells.length) return
    if (fitMode) fit(worldBounds)
    const busiest = wells.reduce((m, w) => (w.r > m.r ? w : m), wells[0])
    const size = camSize()
    if (!camInitedRef.current) {
      camRef.current = clampCam({ cx: busiest.cx, cy: busiest.cy, ...size }, worldBounds)
      viewRef.current = [...camViewBox(camRef.current)]
      svgRef.current?.setAttribute('viewBox', viewRef.current.join(' '))
      camInitedRef.current = true
    } else {
      // keep current pan valid against the new bounds/size
      camRef.current = clampCam({ ...camRef.current, ...size }, worldBounds)
    }
  }, [wells, worldBounds, camSize, fitMode, fit])

  // Recompute cached palette RGBs whenever the palette changes.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const cs = getComputedStyle(el)
    const read = (name: string, fallback: RGB): RGB => {
      const v = cs.getPropertyValue(name).trim()
      return v ? parseColor(v) : fallback
    }
    paletteRgbRef.current = {
      cool: read('--c-cool', DEFAULT_RGB.cool),
      warm: read('--c-warm', DEFAULT_RGB.warm),
      hot: read('--c-hot', DEFAULT_RGB.hot),
    }
  }, [paletteId])

  const registerNode = useCallback((id: string, g: SVGGElement | null) => {
    if (!g) {
      elRef.current.delete(id)
      return
    }
    elRef.current.set(id, {
      g,
      core: g.querySelector('.cst-core'),
      glow: g.querySelector('.cst-glow'),
      pulseWrap: g.querySelector('.cst-pulse-wrap'),
      label: g.querySelector('.cst-label'),
    })
  }, [])

  // ---- the animation loop ----
  useEffect(() => {
    let raf = 0
    const hasOrbit = (n: SimNode) => orbitIdsRef.current.has(n.id)

    let last = -Infinity
    const frame = (ts: number) => {
      if (ts - last < (nodesRef.current.length > 250 ? 65 : 30)) {
        raf = requestAnimationFrame(frame)
        return
      }
      last = ts
      const now = Date.now()
      const activityAt = useUIStore.getState().sessionActivityAt
      const flagged = flaggedRef.current
      const { cool, warm, hot } = paletteRgbRef.current
      const tauSec = tauRef.current
      const metas = nodesRef.current
      const sim = simRef.current

      for (const m of metas) {
        const s = sim.get(m.id)
        if (!s) continue
        s.heat = heat(activityAt[m.id] ?? m.lastActivity, now, tauSec)
        s.attention = flagged.has(m.id)
      }

      if (!focusedRef.current && !paused) {
        stepSimulation(simListRef.current, wellByKeyRef.current, hasOrbit, paddedBoundsRef.current)
      }

      // camera: snap to pan while dragging, else ease toward target (pan or drill box)
      const target =
        focusedRef.current && drillBoxRef.current ? drillBoxRef.current : camViewBox(camRef.current)
      const vb = viewRef.current
      if (paused || reduced || (draggingRef.current && !focusedRef.current)) {
        for (let i = 0; i < 4; i++) vb[i] = target[i]
        svgRef.current?.setAttribute('viewBox', vb.join(' '))
      } else {
        let moved = false
        for (let i = 0; i < 4; i++) {
          const d = target[i] - vb[i]
          if (Math.abs(d) > 0.5) {
            vb[i] += d * 0.16
            moved = true
          } else vb[i] = target[i]
        }
        if (moved) svgRef.current?.setAttribute('viewBox', vb.join(' '))
      }

      for (const m of metas) {
        const s = sim.get(m.id)
        const els = elRef.current.get(m.id)
        if (!s || !els) continue
        const h = m.intensity ?? s.heat
        const col = tempColor(h, cool, warm, hot)
        const r = m.baseR * (0.82 + 0.18 * h)
        els.g.style.transform = `translate(${s.x}px, ${s.y}px)`
        els.g.style.opacity = s.attention ? '1' : (0.74 + 0.26 * h).toFixed(3)
        if (els.core) {
          els.core.setAttribute('r', r.toFixed(2))
          els.core.setAttribute('fill', col)
          els.core.style.filter =
            h > 0.6 && metas.length < 200
              ? `drop-shadow(0 0 ${(m.baseR * 0.7 * h).toFixed(1)}px ${col})`
              : 'none'
        }
        if (els.glow) {
          els.glow.setAttribute('fill', col)
          els.glow.style.opacity = (metas.length > 200 ? 0 : 0.26 * h).toFixed(3)
        }
        if (els.pulseWrap) els.pulseWrap.style.opacity = Math.max(0, s.heat - 0.06).toFixed(3)
        if (els.label) els.label.style.opacity = (0.8 + 0.2 * h).toFixed(3)
      }

      raf = requestAnimationFrame(frame)
    }
    raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
  }, [paused, reduced])

  // ---- tooltip ----
  const showTooltip = (e: React.MouseEvent, m: NodeMeta) => {
    const t = tooltipRef.current
    if (!t || draggingRef.current) return
    const flagged = flaggedRef.current.has(m.id)
    t.style.opacity = '1'
    t.style.left = `${e.clientX}px`
    t.style.top = `${e.clientY + 16}px`
    // Built as elements: names come from whoever sent the events, and as HTML they
    // could put a page of their own in front of an operator.
    const el = (tag: string, className: string, ...content: (string | Node)[]) => {
      const node = document.createElement(tag)
      if (className) node.className = className
      node.append(...content)
      return node
    }
    const row = (label: string, value: string) =>
      el('div', 'cst-tt-row', el('span', '', label), el('b', '', value))
    t.replaceChildren(
      el('div', 'cst-tt-slug', m.slug),
      row('project', m.projectName),
      row('agents', agentsOf(m.session).join(', ')),
      row('agent count', String(m.session.agentCount ?? '—')),
      row('total events', m.session.eventCount?.toLocaleString() ?? '—'),
      ...(explorer.activity
        ? [row('window events', (explorer.volumes.get(m.id) ?? 0).toLocaleString())]
        : []),
      row('last active', dateText(m.lastActivity)),
      ...(flagged ? [el('div', 'cst-tt-attn', '● needs attention')] : []),
    )
    t.style.left =
      Math.max(4, Math.min(e.clientX + 10, window.innerWidth - t.offsetWidth - 8)) + 'px'
    t.style.top =
      Math.max(4, Math.min(e.clientY + 16, window.innerHeight - t.offsetHeight - 8)) + 'px'
  }
  const hideTooltip = () => {
    point(null)
    if (tooltipRef.current) tooltipRef.current.style.opacity = '0'
  }

  // ---- focus / drill-in ----
  const focus = (id: string) => {
    const s = simRef.current.get(id)
    if (!s) return
    const { w: cw, h: ch } = containerSizeRef.current
    const aspect = cw && ch ? cw / ch : 16 / 9
    const zh = DRILL_VIEW_H
    const zw = zh * aspect
    drillBoxRef.current = [s.x - zw / 2, s.y - zh / 2, zw, zh]
    setFocusedId(id)
    hideTooltip()
    const sess = sessions.find((x) => x.id === id)
    useUIStore.getState().setPreviewSession(id, sess?.projectId ?? null)
  }
  const unfocus = useCallback(() => {
    drillBoxRef.current = null
    setFocusedId(null)
    useUIStore.getState().clearPreviewSession()
  }, [])

  useEffect(() => () => useUIStore.getState().clearPreviewSession(), [])

  useEffect(() => {
    if (!focusedId) return
    if (!sessions.some((s) => s.id === focusedId)) {
      unfocus()
      return
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') unfocus()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [focusedId, sessions, unfocus])

  // ---- pan (drag the canvas) ----
  const onPointerDown = (e: React.PointerEvent) => {
    if (focusedRef.current) return
    // Arm a potential pan, but DON'T capture the pointer yet — capturing on
    // press would steal the `click` from a star and break drill-in. We capture
    // only once movement crosses the drag threshold (in onPointerMove).
    draggingRef.current = true
    movedRef.current = false
    panStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      cx: camRef.current.cx,
      cy: camRef.current.cy,
    }
  }
  const onPointerMove = (e: React.PointerEvent) => {
    if (!draggingRef.current) return
    const st = panStartRef.current
    const dx = e.clientX - st.x
    const dy = e.clientY - st.y
    if (!movedRef.current) {
      if (Math.abs(dx) + Math.abs(dy) <= DRAG_THRESH) return // still a click, not a pan
      movedRef.current = true
      setFitMode(false)
      hideTooltip()
      svgRef.current?.setPointerCapture?.(e.pointerId)
      capturedRef.current = true
      if (svgRef.current) svgRef.current.style.cursor = 'grabbing'
    }
    const perPx = camRef.current.w / (containerSizeRef.current.w || 1)
    camRef.current = clampCam(
      { ...camRef.current, cx: st.cx - dx * perPx, cy: st.cy - dy * perPx },
      worldBoundsRef.current,
    )
  }
  const onPointerUp = (e: React.PointerEvent) => {
    draggingRef.current = false
    if (capturedRef.current) {
      svgRef.current?.releasePointerCapture?.(e.pointerId)
      capturedRef.current = false
    }
    if (svgRef.current) svgRef.current.style.cursor = ''
  }
  const onBackgroundClick = () => {
    if (movedRef.current) {
      movedRef.current = false
      return
    }
    if (focusedId) unfocus()
  }
  const recenter = useCallback(() => {
    const ws = wells
    if (!ws.length) return
    const busiest = ws.reduce((m, w) => (w.r > m.r ? w : m), ws[0])
    camRef.current = clampCam(
      { cx: busiest.cx, cy: busiest.cy, ...camSize() },
      worldBoundsRef.current,
    )
  }, [wells, camSize])

  const focusedSim = focusedId ? simRef.current.get(focusedId) : null

  const selectPalette = (id: string) => {
    setPaletteId(id)
    tenantStorage.setItem(PALETTE_STORAGE_KEY, id)
  }
  const onWindowChange = (ms: number) => {
    setWindow(ms)
    // The visible projects change with the window — recenter on the next pack.
    camInitedRef.current = false
  }
  const onToggleCollapsed = () => {
    setCollapsed((c) => {
      const next = !c
      tenantStorage.setItem(COLLAPSED_STORAGE_KEY, next ? '1' : '0')
      return next
    })
  }

  return (
    <div className="cst-layout">
      <div
        ref={containerRef}
        data-palette={paletteId}
        className={
          'constellation' +
          (focusedId ? ' constellation--focused' : '') +
          (reduced || paused ? ' constellation--reduced' : '') +
          (labels ? ' show-labels' : '')
        }
      >
        <svg
          ref={svgRef}
          className="constellation__svg"
          viewBox="-800 -500 1600 1000"
          preserveAspectRatio="xMidYMid slice"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          aria-label="Session constellation"
          onClick={onBackgroundClick}
          onDoubleClick={() => {
            if (!focusedId) {
              setFitMode(true)
              fit(worldBounds)
            }
          }}
        >
          <g className="cst-field">
            {wells.map((w) => {
              const small = wells.length > 12 && w.r < SMALL_WELL_R
              return (
                <g
                  key={w.key}
                  className={'cst-well-g' + (hoverProject === w.key ? ' lit' : '')}
                  onClick={(e) => {
                    if (!movedRef.current && !focusedId) {
                      e.stopPropagation()
                      useExplorer.setState({ project: w.key })
                      setFitMode(true)
                    }
                  }}
                  style={{ transform: `translate(${w.cx}px, ${w.cy}px)` }}
                >
                  <circle className="cst-well" cx={0} cy={0} r={w.r} />
                  <circle className="cst-well-ring" cx={0} cy={0} r={w.r} />
                  <text
                    className={'cst-well-label' + (small ? ' cst-well-label--small' : '')}
                    x={0}
                    y={-w.r - 10}
                  >
                    {wellNames.get(w.key)}
                  </text>
                </g>
              )
            })}
            {nodes.map((m) => {
              const orbitR = m.baseR + 16
              const flagged = flaggedSet.has(m.id)
              return (
                <g
                  key={m.id}
                  ref={(g) => registerNode(m.id, g)}
                  className={
                    'cst-star' +
                    (focusedId === m.id ? ' cst-star--focused' : '') +
                    (hovered === m.id
                      ? ' lit'
                      : hoverProject && hoverProject !== m.projectKey
                        ? ' dim'
                        : '')
                  }
                  role="button"
                  tabIndex={focusedId ? -1 : 0}
                  aria-label={'Preview ' + m.slug + ' in ' + m.projectName}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      focus(m.id)
                    }
                  }}
                  onFocus={() => point(m.id)}
                  onBlur={hideTooltip}
                  onMouseEnter={() => point(m.id)}
                  onMouseMove={(e) => !focusedId && showTooltip(e, m)}
                  onMouseLeave={hideTooltip}
                  onClick={(e) => {
                    e.stopPropagation()
                    if (movedRef.current) {
                      movedRef.current = false
                      return
                    }
                    focus(m.id)
                  }}
                >
                  <g className="cst-pulse-wrap" style={{ opacity: 0 }}>
                    <circle className="cst-pulse" cx={0} cy={0} r={12} />
                  </g>
                  <circle
                    className="cst-glow"
                    cx={0}
                    cy={0}
                    r={m.baseR * 1.5}
                    style={{ filter: 'blur(6px)', opacity: 0 }}
                    fill="var(--c-cool)"
                  />
                  {m.orbitDots > 0 && (
                    <>
                      <circle className="cst-orbit-path" cx={0} cy={0} r={orbitR} />
                      <g
                        className="cst-orbit"
                        style={{ animationDuration: `${11 + m.orbitDots * 3}s` }}
                      >
                        {Array.from({ length: m.orbitDots }).map((_, i) => {
                          const a = (i / m.orbitDots) * Math.PI * 2
                          const sx = Math.cos(a) * orbitR
                          const sy = Math.sin(a) * orbitR
                          return (
                            <g key={i}>
                              <line className="cst-edge" x1={0} y1={0} x2={sx} y2={sy} />
                              <circle
                                className="cst-sub"
                                cx={sx}
                                cy={sy}
                                r={4.5}
                                fill="var(--c-warm)"
                              />
                            </g>
                          )
                        })}
                      </g>
                    </>
                  )}
                  <circle className="cst-core" cx={0} cy={0} r={m.baseR} fill="var(--c-cool)" />
                  {flagged && (
                    <>
                      <circle className="cst-flare" cx={0} cy={0} r={15} />
                      <circle className="cst-flare cst-flare--b" cx={0} cy={0} r={15} />
                    </>
                  )}
                  <text className="cst-label" x={0} y={m.baseR + 13}>
                    {m.slug}
                  </text>
                </g>
              )
            })}
          </g>
          <g ref={drillLayerRef} className={'cst-drill' + (focusedId ? ' cst-drill--show' : '')} />
        </svg>

        {focusedId && focusedSim && (
          <DrillIn
            key={focusedId}
            sessionId={focusedId}
            slug={nodes.find((n) => n.id === focusedId)?.slug ?? focusedId.slice(0, 8)}
            originX={focusedSim.x}
            originY={focusedSim.y}
            portalTarget={drillLayerRef.current}
            onClose={unfocus}
            onOpen={() => {
              const s = sessions.find((x) => x.id === focusedId)
              if (s) {
                useUIStore.getState().clearPreviewSession()
                onOpenSession(s)
              }
            }}
          />
        )}

        {!focusedId && (
          <>
            <div className="cst-key">
              <button
                title="Switch between recent activity and event volume"
                onClick={() =>
                  useExplorer.setState({ color: color === 'volume' ? 'recent' : 'volume' })
                }
              >
                {volume ? 'Window events' : 'Recency'} ⇄
              </button>
              <span>{volume ? '0' : 'Idle'}</span>
              <i />
              <span>{volume ? peak.toLocaleString() : 'Live'}</span>
            </div>
            <div className="cst-tools">
              <button title="Zoom in" aria-label="Zoom in" onClick={() => zoom(viewH / 1.3)}>
                <Plus size={15} />
              </button>
              <span>{zoomPercent(viewH)}%</span>
              <button title="Zoom out" aria-label="Zoom out" onClick={() => zoom(viewH * 1.3)}>
                <Minus size={15} />
              </button>
              <button
                title="Fit all projects"
                aria-label="Fit all projects"
                onClick={() => {
                  setFitMode(true)
                  fit(worldBounds)
                }}
              >
                <Maximize size={15} />
              </button>
              <button
                aria-pressed={paused}
                title={paused ? 'Resume motion' : 'Pause motion'}
                aria-label={paused ? 'Resume motion' : 'Pause motion'}
                onClick={() => pause(!paused)}
              >
                {paused ? <Play size={15} /> : <Pause size={15} />}
              </button>
              <button
                aria-pressed={labels}
                title="Session labels"
                aria-label="Session labels"
                onClick={() => useExplorer.setState({ labels: !labels })}
              >
                <Tags size={15} />
              </button>
              <button
                aria-pressed={rail}
                title="Session panel"
                aria-label="Session panel"
                onClick={() => useExplorer.setState({ rail: !rail })}
              >
                <PanelRight size={15} />
              </button>
            </div>
            <ConstellationControls
              collapsed={collapsed}
              onToggleCollapsed={onToggleCollapsed}
              paletteId={paletteId}
              onPalette={selectPalette}
              windowMs={windowMs}
              onWindow={onWindowChange}
              viewH={viewH}
              onZoom={(v) => zoom(v)}
              reduced={reduced}
              onReduced={setReduced}
              tau={tau}
              onTau={setTau}
              onRecenter={recenter}
            />
          </>
        )}

        <div className="cst-tooltip" ref={tooltipRef} />
      </div>
      {rail && <RankedSessions {...props} point={point} hovered={hovered} preview={focus} />}
    </div>
  )
}

interface ControlsProps {
  collapsed: boolean
  onToggleCollapsed: () => void
  paletteId: string
  onPalette: (id: string) => void
  windowMs: number
  onWindow: (ms: number) => void
  viewH: number
  onZoom: (vh: number) => void
  reduced: boolean
  onReduced: (v: boolean) => void
  tau: number
  onTau: (v: number) => void
  onRecenter: () => void
}

function ConstellationControls({
  collapsed,
  onToggleCollapsed,
  paletteId,
  onPalette,
  windowMs,
  onWindow,
  viewH,
  onZoom,
  reduced,
  onReduced,
  tau,
  onTau,
  onRecenter,
}: ControlsProps) {
  // Commit on release so a refetch cannot unmount an active range input.
  const [draft, setDraft] = useState<number>()
  const applyWindow = () => {
    if (draft == null) return
    onWindow(draft)
    setDraft(undefined)
  }
  return (
    <div className={'cst-panel cst-controls' + (collapsed ? ' cst-controls--collapsed' : '')}>
      <button
        className="cst-gear"
        onClick={onToggleCollapsed}
        aria-label={collapsed ? 'Show controls' : 'Hide controls'}
        title={collapsed ? 'Show controls' : 'Hide controls'}
      >
        <Settings className="h-4 w-4" />
      </button>
      {!collapsed && (
        <div className="cst-controls-body">
          <div className="cst-panel-h">Palette</div>
          <div className="cst-row">
            {PALETTES.map((p) => (
              <button
                key={p.id}
                className={'cst-btn' + (p.id === paletteId ? ' cst-btn--on' : '')}
                onClick={() => onPalette(p.id)}
              >
                {p.name}
              </button>
            ))}
          </div>
          <div className="cst-slider">
            <label htmlFor="cst-window">window</label>
            <input
              id="cst-window"
              type="range"
              min={0}
              max={1}
              step={0.001}
              value={windowMsToPos(draft ?? windowMs)}
              onChange={(e) => setDraft(windowPosToMs(Number(e.target.value)))}
              onPointerUp={applyWindow}
              onKeyUp={applyWindow}
              onBlur={applyWindow}
            />
            <span>{fmtDuration(draft ?? windowMs)}</span>
          </div>
          <div className="cst-slider">
            <label htmlFor="cst-zoom">zoom</label>
            <input
              id="cst-zoom"
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={viewHToZoomPos(viewH)}
              onChange={(e) => onZoom(zoomPosToViewH(Number(e.target.value)))}
            />
            <span>{zoomPercent(viewH)}%</span>
          </div>
          <div className="cst-slider">
            <label htmlFor="cst-tau">decay τ</label>
            <input
              id="cst-tau"
              type="range"
              min={15}
              max={300}
              value={tau}
              onChange={(e) => onTau(Number(e.target.value))}
            />
            <span>{tau}s</span>
          </div>
          <div className="cst-row">
            <button
              className={'cst-btn' + (reduced ? ' cst-btn--on' : '')}
              onClick={() => onReduced(!reduced)}
            >
              Reduce motion
            </button>
            <button className="cst-btn" onClick={onRecenter}>
              Recenter
            </button>
          </div>
          <div className="cst-meta">
            Drag to pan · scroll to zoom · double-click to fit. Select a project to filter, or a
            star to preview. Size shows lifetime events.
          </div>
        </div>
      )}
    </div>
  )
}
