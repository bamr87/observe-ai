// Machines: what each one reports, and what may be asked of it.
//
// The server never connects to a machine. A report is answered with the requests
// that wait for it, and the machine decides, by its own settings, whether to
// carry them out. What it says it would refuse is not even queued.

import { Hono, type Context } from 'hono'
import { apiError } from '../errors'
import type { AppEnv } from '../platform/gate'
import type { Platform } from '../platform/platform'
import { BadReport, JOB_VERBS, parseReport, SEVERITIES, type Severity } from './report'
import type { MachineRow, MachineStore } from './store'

type C = Context<AppEnv>

/** Seconds between reports while somebody has the machine's page open. */
const WATCHED_EVERY = 5
const WATCHED_MS = 60_000
const watched = new WeakMap<Platform, Map<string, number>>()
const lookedAt = (c: C) => {
  const platform = c.get('platform')
  if (!watched.has(platform)) watched.set(platform, new Map())
  return watched.get(platform)!
}
const MAX_MACHINES = 500
const PATTERN_VERBS = ['mute', 'unmute', 'judge'] as const

const machines = (c: C): MachineStore => c.get('store').machines

/** Three reports missed, or a minute and a half: a machine that restarts is not away. */
export const isOnline = (m: MachineRow, now = Date.now()) =>
  now - m.lastSeen < Math.max(m.snapshot.every * 3000, 90_000)

function summary(store: MachineStore, m: MachineRow) {
  const { snapshot } = m
  const open = store.openAlerts(m.name)
  const online = isOnline(m)
  return {
    name: m.name,
    online,
    firstSeen: m.firstSeen,
    lastSeen: m.lastSeen,
    facts: snapshot.facts,
    errors: snapshot.errors,
    /** 0 fine, 1 needs a look, 2 needs someone now. An old report says nothing about now. */
    level: online ? Math.max(0, ...snapshot.checks.map((x) => x.level)) : 1,
    openAlerts: open,
    resources: snapshot.resources,
    jobs: {
      total: snapshot.jobs.length,
      failing: snapshot.jobs.filter((j) => j.level > 0).length,
    },
  }
}

function found(c: C): MachineRow | Response {
  return machines(c).get(c.req.param('machine') ?? '') ?? apiError(c, 404, 'No such machine')
}

const body = async (c: C): Promise<Record<string, unknown>> => {
  const raw = await c.req.json().catch(() => null)
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
}

const router = new Hono<AppEnv>()

router.post('/machines/report', async (c) => {
  const tenant = c.get('tenant')
  const { tokenId } = c.get('principal')
  let report
  try {
    report = parseReport(await body(c), tenant.settings.content)
  } catch (err) {
    if (err instanceof BadReport) return apiError(c, 422, err.message, { code: 'BAD_REPORT' })
    throw err
  }
  const store = machines(c)
  const known = store.get(report.machine)
  // One token speaks for one machine. Without this, whoever holds any machine's
  // token could answer for all of them, and take the requests meant for them.
  if (known && known.tokenId !== tokenId) {
    const { control } = c.get('platform')
    const now = Date.now()
    const alive = control
      .listTokens(tenant.id)
      .some((t) => t.id === known.tokenId && !t.revokedAt && (!t.expiresAt || t.expiresAt > now))
    if (alive) {
      return apiError(c, 409, `${report.machine} reports with another token`, {
        code: 'OTHER_TOKEN',
        details: 'Revoke that token first, or give this machine another name',
      })
    }
  }
  if (!known) {
    const all = store.list()
    const other = all.find((m) => m.tokenId === tokenId)
    if (other) {
      return apiError(c, 409, `This token already speaks for ${other.name}`, {
        code: 'TOKEN_IN_USE',
        details: 'Create a token for each machine, or forget the old name first',
      })
    }
    if (all.length >= MAX_MACHINES) return apiError(c, 409, `At most ${MAX_MACHINES} machines`)
  }
  const { alertsAfter, requests } = store.receive(report, tokenId)
  const seen = lookedAt(c).get(`${tenant.id}/${report.machine}`) ?? 0
  return c.json({
    ok: true,
    alerts_after: alertsAfter,
    ...(Date.now() - seen < WATCHED_MS ? { next: WATCHED_EVERY } : {}),
    requests: requests.map(({ id, verb, target, args, by }) => ({ id, verb, target, args, by })),
  })
})

router.get('/machines', (c) => {
  const store = machines(c)
  return c.json({ machines: store.list().map((m) => summary(store, m)) })
})

router.get('/machines/:machine', (c) => {
  const m = found(c)
  if (m instanceof Response) return m
  lookedAt(c).set(`${c.get('tenant').id}/${m.name}`, Date.now())
  const store = machines(c)
  const { checks, jobs, alertVerbs } = m.snapshot
  return c.json({
    ...summary(store, m),
    checks,
    jobs,
    alertVerbs,
    requests: store.requests(m.name),
  })
})

router.get('/machines/:machine/alerts', (c) => {
  const m = found(c)
  if (m instanceof Response) return m
  const limit = Number(c.req.query('limit') ?? 200)
  const before = Number(c.req.query('before') ?? 0)
  const state = c.req.query('state') ?? 'open'
  const severity = (c.req.query('severity') ?? '').split(',').filter(Boolean)
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    return apiError(c, 400, 'limit is a whole number from 1 to 500')
  }
  if (!Number.isSafeInteger(before) || before < 0) return apiError(c, 400, 'before is an alert id')
  if (state !== 'open' && state !== 'all') return apiError(c, 400, 'state is open or all')
  if (!severity.every((s) => (SEVERITIES as readonly string[]).includes(s))) {
    return apiError(c, 400, `severity is one or more of ${SEVERITIES.join(', ')}`)
  }
  const alerts = machines(c).alerts(m.name, {
    open: state === 'open',
    severity: severity as Severity[],
    before,
    limit,
  })
  return c.json({ alerts, more: alerts.length === limit })
})

/** Queue a request, unless the machine is away or the same one is on its way. */
function ask(c: C, m: MachineRow, verb: string, target: string, args = {}) {
  if (!isOnline(m)) {
    return apiError(c, 409, `${m.name} has not reported lately`, { code: 'AWAY' })
  }
  const store = machines(c)
  const waiting = store.pending(m.name, verb, target)
  if (waiting) return c.json({ request: waiting }, 202)
  const by = c.get('principal').name
  return c.json({ request: store.ask({ machine: m.name, verb, target, args, by }) }, 202)
}

router.post('/machines/:machine/jobs/:verb', async (c) => {
  const m = found(c)
  if (m instanceof Response) return m
  const verb = JOB_VERBS.find((v) => v === c.req.param('verb'))
  if (!verb) return apiError(c, 404, 'Not found')
  const { job: id } = await body(c)
  const job = m.snapshot.jobs.find((j) => j.id === id)
  if (!job) return apiError(c, 404, `No such job on ${m.name}`)
  if (!job.can.includes(verb)) {
    return apiError(c, 403, `${m.name} does not allow ${verb} for ${job.name}`, {
      code: 'NOT_ALLOWED',
      details: `List ${job.id} under [observe.allow] ${verb} in the machine's own file`,
    })
  }
  return ask(c, m, verb, job.id)
})

router.post('/machines/:machine/alerts/ack', async (c) => {
  const m = found(c)
  if (m instanceof Response) return m
  const { ids } = await body(c)
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(Number.isSafeInteger)) {
    return apiError(c, 400, 'ids is a list of 1 to 500 alert ids')
  }
  const store = machines(c)
  const done = store.acknowledge(m.name, ids as number[])
  // Here it counts at once. The machine hears of it too, if it listens.
  if (done.length && m.snapshot.alertVerbs.includes('ack')) {
    const by = c.get('principal').name
    store.ask({ machine: m.name, verb: 'ack', target: '', args: { ids: done }, by })
  }
  return c.json({ acknowledged: done.length })
})

router.post('/machines/:machine/patterns/:fp/:verb', async (c) => {
  const m = found(c)
  if (m instanceof Response) return m
  const fp = c.req.param('fp')
  const verb = PATTERN_VERBS.find((v) => v === c.req.param('verb'))
  if (!verb || !/^[0-9a-f]{1,64}$/.test(fp)) return apiError(c, 404, 'Not found')
  if (!m.snapshot.alertVerbs.includes(verb)) {
    return apiError(c, 403, `${m.name} does not take this from the dashboard`, {
      code: 'NOT_ALLOWED',
      details: "Set [observe.allow] alerts = true in the machine's own file",
    })
  }
  const { days, reason } = await body(c)
  const args =
    verb === 'mute'
      ? {
          days: typeof days === 'number' && days > 0 && days <= 365 ? days : 30,
          reason: typeof reason === 'string' ? reason.slice(0, 200) : '',
        }
      : {}
  return ask(c, m, verb, fp, args)
})

router.delete('/machines/:machine', (c) => {
  const m = found(c)
  if (m instanceof Response) return m
  machines(c).remove(m.name)
  return c.json({ ok: true })
})

export default router
