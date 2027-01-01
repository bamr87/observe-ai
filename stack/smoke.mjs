#!/usr/bin/env node
// Proves the stack carries data and keeps to its promises, against a throwaway
// compose project with its own network, volumes and ports:
//
//   node stack/smoke.mjs [--keep] [--running <env file>]
//
// It sends events, metrics, logs and traces for two tenants with a made-up
// secret of every kind in them, then reads each store back. It needs Docker
// with Compose and about 4 GB of free memory. OBSERVE_AI_IMAGE names the image.
import { execFileSync, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IN_CONTEXT, SECRETS } from '../test/fixtures/secrets.mjs'

const here = import.meta.dirname
const argv = process.argv.slice(2)
const running = argv.includes('--running') ? argv[argv.indexOf('--running') + 1] : null
const keep = argv.includes('--keep') || running
const dir = running ? null : mkdtempSync(join(tmpdir(), 'observe-ai-smoke-'))
const envFile = running ?? join(dir, 'env')

if (!running) {
  const parts = ['metrics', 'logs', 'traces']
  execFileSync(join(here, 'init.sh'), parts, { env: { ...process.env, ENV_FILE: envFile } })
  const name = 'observe-ai-smoke'
  const own = { OBSERVE_AI_PROJECT: name, OBSERVE_AI_NETWORK: name, OBSERVE_AI_OFFLINE: 1 }
  const ports =
    'OBSERVE_AI OTLP_HTTP GRAFANA KIBANA PHOENIX PROMETHEUS ELASTICSEARCH LOGS_CI LOGS_JOURNAL'
  ports.split(' ').forEach((p, i) => (own[`${p}_PORT`] = 14990 + i))
  if (process.env.OBSERVE_AI_IMAGE) own.OBSERVE_AI_IMAGE = process.env.OBSERVE_AI_IMAGE
  // What an installation adds from outside the checkout.
  own.SCRAPE_CONFIG_DIR = join(dir, 'scrape')
  own.GRAFANA_DASHBOARDS_DIR = join(dir, 'boards')
  own.LOGS_RETENTION = 'journal=3 app=45'
  mkdirSync(own.SCRAPE_CONFIG_DIR)
  mkdirSync(own.GRAFANA_DASHBOARDS_DIR)
  writeFileSync(
    join(own.SCRAPE_CONFIG_DIR, 'own.yml'),
    "scrape_configs:\n  - job_name: own\n    static_configs: [{ targets: ['grafana:3000'] }]\n",
  )
  writeFileSync(
    join(own.GRAFANA_DASHBOARDS_DIR, 'own.json'),
    JSON.stringify({ uid: 'own-board', title: 'Own', panels: [], schemaVersion: 41 }),
  )
  const lines = Object.entries(own).map(([k, v]) => `${k}=${v}\n`)
  appendFileSync(envFile, lines.join(''))
}
const env = Object.fromEntries(
  readFileSync(envFile, 'utf8')
    .split('\n')
    .filter((l) => l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
)
const files = ['compose.yml', 'compose.expose.yml'].flatMap((f) => ['-f', join(here, f)])
const compose = (...args) =>
  spawnSync('docker', ['compose', '--env-file', envFile, ...files, ...args], { encoding: 'utf8' })

const url = (port, path) => `http://127.0.0.1:${env[`${port}_PORT`]}${path}`
const basic = (user, pass) => ({
  authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`,
})
const bearer = (token) => ({ authorization: `Bearer ${token}` })
async function call(port, path, { headers = {}, body, method } = {}) {
  const res = await fetch(url(port, path), {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, text, json }
}
/** Ask until the answer is good: every store takes a moment to show new data. */
async function until(ask, good, seconds = 90) {
  const end = Date.now() + seconds * 1000
  let last
  for (;;) {
    last = await ask().catch((err) => ({ status: 0, text: String(err), json: null }))
    if (good(last) || Date.now() > end) return last
    await new Promise((r) => setTimeout(r, 1000))
  }
}

let failed = 0
function check(what, ok, detail = '') {
  if (!ok) failed++
  console.log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || !detail ? '' : `\n       ${String(detail).slice(0, 400)}`}`,
  )
}

const leaks = [
  ...Object.values(SECRETS).map((s) => s.slice(0, 24)),
  ...IN_CONTEXT.map(([, s]) => s),
]
const everySecret = [...Object.values(SECRETS), ...IN_CONTEXT.map(([text]) => text)].join(' | ')
const leaked = (text) => leaks.filter((s) => text.includes(s))
const attr = (key, value) => ({
  key,
  value: typeof value === 'number' ? { doubleValue: value } : { stringValue: value },
})
const now = () => `${BigInt(Date.now()) * 1_000_000n}`
const id = (n) =>
  Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('')
// Marks what this run sent, so that an earlier run cannot answer for it.
const run = `run${id(8)}`
const service = `claude-${run}`
const resource = (tenant) => ({
  attributes: [attr('service.name', service), attr('tenant.id', tenant)],
})

async function dashboard() {
  const cli = (...args) =>
    compose(
      'exec',
      '-T',
      'observe-ai',
      'node',
      '--import',
      'tsx',
      'src/cli.ts',
      ...args,
    ).stdout.trim()
  await until(
    () => call('OBSERVE_AI', '/api/health'),
    (r) => r.status === 200,
  )
  for (const tenant of ['acme', 'globex']) cli('tenant', 'create', tenant)
  const token = cli('token', 'create', '--role', 'admin', '--name', 'smoke', '--tenant', 'acme')
  const other = cli('token', 'create', '--role', 'viewer', '--name', 'smoke', '--tenant', 'globex')
  const event = {
    agentClass: 'claude-code',
    sessionId: run,
    agentId: 'smoke',
    hookName: 'PostToolUse',
    timestamp: Date.now(),
    payload: { tool_name: 'Bash', tool_response: { stdout: everySecret } },
  }
  const sent = await call('OBSERVE_AI', '/api/events', { headers: bearer(token), body: event })
  check('dashboard: an event is stored', sent.status === 201, sent.text)
  const path = `/api/sessions/${run}/events`
  const own = await call('OBSERVE_AI', path, { headers: bearer(token) })
  check('dashboard: it is masked', own.json?.length === 1 && !leaked(own.text).length, own.text)
  const foreign = await call('OBSERVE_AI', path, { headers: bearer(other) })
  check('dashboard: another tenant sees nothing', !foreign.text.includes('Bash'), foreign.text)
  check('dashboard: no token, no answer', (await call('OBSERVE_AI', path)).status === 401)
  return { acme: token, globex: other }
}

const otlp = (path, body, headers = bearer(env.OTLP_TOKEN)) =>
  call('OTLP_HTTP', path, { body, headers })
async function send() {
  await until(
    () => otlp('/v1/metrics', { resourceMetrics: [] }),
    (r) => r.status === 200,
    30,
  )
  check('collector: refuses a stranger', (await otlp('/v1/logs', {}, {})).status === 401)
  for (const tenant of ['acme', 'globex', '../Not A Slug']) {
    const metric = {
      name: run,
      gauge: {
        dataPoints: [{ asDouble: 1, timeUnixNano: now(), attributes: [attr('note', everySecret)] }],
      },
    }
    await otlp('/v1/metrics', {
      resourceMetrics: [{ resource: resource(tenant), scopeMetrics: [{ metrics: [metric] }] }],
    })
    const record = {
      timeUnixNano: now(),
      body: { stringValue: `claude_code.tool_result ${run}` },
      attributes: [
        attr('event.name', 'claude_code.tool_result'),
        attr('tool_parameters', everySecret),
        attr('api_key', 'plain'),
      ],
    }
    await otlp('/v1/logs', {
      resourceLogs: [{ resource: resource(tenant), scopeLogs: [{ logRecords: [record] }] }],
    })
    const span = {
      traceId: id(32),
      spanId: id(16),
      name: 'claude_code.llm_request',
      kind: 1,
      startTimeUnixNano: now(),
      endTimeUnixNano: now(),
      attributes: [
        attr('model', 'claude-smoke'),
        attr('note', everySecret),
        ...Object.values(SECRETS).map((s, i) => attr(`n${i}`, `x ${s}`)),
      ],
    }
    await otlp('/v1/traces', {
      resourceSpans: [{ resource: resource(tenant), scopeSpans: [{ spans: [span] }] }],
    })
  }
}

async function metrics() {
  const ask = (query) => () =>
    call('PROMETHEUS', `/api/v1/query?query=${encodeURIComponent(query)}`)
  const rows = (r) => r.json?.data?.result ?? []
  const got = await until(ask(run), (r) => rows(r).length === 3)
  const tenants = rows(got).map((r) => r.metric.tenant)
  check(
    'prometheus: a label names the tenant',
    tenants.sort().join() === 'acme,default,globex',
    got.text,
  )
  check(
    'prometheus: labels are masked',
    rows(got).length && !leaked(got.text).length,
    leaked(got.text),
  )
  const app = await until(
    ask('observe_ai_events_ingested_total{tenant="acme"}'),
    (r) => rows(r).length,
  )
  check(
    "prometheus: reads the dashboard's counters with its token",
    rows(app)[0]?.value[1] > 0,
    app.text,
  )
  if (!running) {
    const own = await until(ask('up{job="own"}'), (r) => rows(r)[0]?.value[1] === '1')
    check('prometheus: reads SCRAPE_CONFIG_DIR', rows(own)[0]?.value[1] === '1', own.text)
  }
  check(
    'prometheus: rules load',
    (await call('PROMETHEUS', '/api/v1/rules')).text.includes('TargetDown'),
  )
}

async function logs() {
  const reader = { headers: basic('observe_reader', env.LOGS_READER_PASSWORD) }
  const intake = { headers: basic('observe', env.LOGS_INTAKE_PASSWORD) }
  const line = [{ message: `${run} ${everySecret}`, ci: { conclusion: 'failure' } }]
  await until(
    () => call('LOGS_CI', '/', { ...intake, body: line }),
    (r) => r.status === 200,
  )
  const journal = [
    {
      dataset: 'journal',
      message: `${run} ${everySecret}`,
      journal: { priority: '3', template: everySecret },
    },
  ]
  await call('LOGS_JOURNAL', '/', { ...intake, body: journal })
  check('logstash: refuses a stranger', (await call('LOGS_CI', '/', { body: line })).status === 401)
  const ask = () =>
    call('ELASTICSEARCH', `/logs-observe.*/_search?size=50&q=message:${run}`, reader)
  const got = await until(ask, (r) => r.json?.hits?.hits?.length >= 5)
  const streams = new Set(
    (got.json?.hits?.hits ?? []).map((h) => h._index.replace(/^\.ds-|-\d{4}\..*$/g, '')),
  )
  const want = [
    'actions-default',
    'claude-acme',
    'claude-default',
    'claude-globex',
    'journal-default',
  ]
  check(
    'elasticsearch: one data stream per source and tenant',
    want.every((s) => streams.has(`logs-observe.${s}`)),
    [...streams],
  )
  check(
    'elasticsearch: every field is masked',
    streams.size && !leaked(got.text).length,
    leaked(got.text),
  )
  check(
    'elasticsearch: a telling field name is masked',
    got.text.includes('"api_key":"[redacted:secret]"'),
  )
  const journalled = (got.json?.hits?.hits ?? []).find((h) => h._index.includes('journal'))
  check(
    'elasticsearch: a journal priority becomes a level',
    journalled?._source.log.level === 'error',
  )
  const policy = await call('ELASTICSEARCH', '/logs-observe.claude-acme/_ilm/explain', {
    headers: basic('elastic', env.ELASTIC_PASSWORD),
  })
  check(
    'elasticsearch: retention is attached',
    policy.text.includes('"policy":"observe.claude-logs"'),
    policy.text,
  )
  if (!running) {
    const kept = await call('ELASTICSEARCH', '/_ilm/policy/observe.journal-logs', {
      headers: basic('elastic', env.ELASTIC_PASSWORD),
    })
    check('elasticsearch: LOGS_RETENTION sets the days', kept.text.includes('"3d"'), kept.text)
  }
  check('elasticsearch: no password, no answer', (await call('ELASTICSEARCH', '/')).status === 401)
  const write = await call('ELASTICSEARCH', '/logs-observe.x-acme/_doc', {
    ...reader,
    body: { a: 1 },
  })
  check('elasticsearch: the reader cannot write', write.status === 403, write.text)
}

async function traces() {
  const admin = { headers: bearer(env.PHOENIX_ADMIN_SECRET) }
  const spans = (project) => () =>
    call('PHOENIX', `/v1/projects/${encodeURIComponent(project)}/spans`, admin)
  await until(
    () => call('PHOENIX', '/v1/projects', admin),
    (r) => r.text.includes(`acme/${service}`),
  )
  const list = await call('PHOENIX', '/v1/projects', admin)
  const names = (list.json?.data ?? []).map((p) => p.name)
  check(
    'phoenix: one project per tenant and service',
    [`acme/${service}`, `globex/${service}`].every((n) => names.includes(n)),
    names,
  )
  const project = (list.json?.data ?? []).find((p) => p.name === `acme/${service}`)
  const got = await until(spans(project?.id ?? `acme/${service}`), (r) => r.json?.data?.length)
  check(
    'phoenix: a request is an LLM span',
    got.text.includes('"LLM"') && got.text.includes('claude-smoke'),
    got.text,
  )
  check(
    'phoenix: attributes are masked',
    got.json?.data?.length && !leaked(got.text).length,
    leaked(got.text),
  )
  check('phoenix: no key, no answer', (await call('PHOENIX', '/v1/projects')).status === 401)
}

/**
 * What a tenant reads of the stores through the dashboard. Three tenants send the
 * same things at the same time, under one session id, and one tenant's name ends
 * in another's.
 */
async function telemetry(tokens) {
  const probe = `probe${id(8)}`
  const session = id(32)
  const sent = [
    { tenant: 'acme', mark: `${probe}a`, trace: id(32) },
    { tenant: 'globex', mark: `${probe}b`, trace: id(32) },
    { tenant: 'globex-acme', mark: `${probe}c`, trace: id(32) },
  ].map((s) => ({ ...s, attributes: [attr('model', s.mark), attr('session.id', session)] }))
  await otlp('/v1/metrics', {
    resourceMetrics: sent.map(({ tenant, attributes }) => {
      const dataPoints = [{ asDouble: 1, timeUnixNano: now(), attributes }]
      const metrics = [{ name: `claude_code_${probe}`, gauge: { dataPoints } }]
      return { resource: resource(tenant), scopeMetrics: [{ metrics }] }
    }),
  })
  await otlp('/v1/logs', {
    resourceLogs: sent.map(({ tenant, mark, attributes }) => {
      const event = attr('event.name', 'claude_code.api_request')
      const body = { stringValue: mark }
      const logRecords = [{ timeUnixNano: now(), body, attributes: [event, ...attributes] }]
      return { resource: resource(tenant), scopeLogs: [{ logRecords }] }
    }),
  })
  await otlp('/v1/traces', {
    resourceSpans: sent.map(({ tenant, trace, attributes }) => {
      const at = { startTimeUnixNano: now(), endTimeUnixNano: now() }
      const name = 'claude_code.llm_request'
      const spans = [{ traceId: trace, spanId: id(16), name, kind: 1, ...at, attributes }]
      return {
        resource: {
          attributes: [...resource(tenant).attributes.slice(1), attr('service.name', probe)],
        },
        scopeSpans: [{ spans }],
      }
    }),
  })

  const [acme, globex, globexAcme] = sent
  for (const [mine, theirs] of [
    [acme, globexAcme],
    [globex, acme],
  ]) {
    const ask = (path) => () =>
      call('OBSERVE_AI', `/api/telemetry/${path}`, { headers: bearer(tokens[mine.tenant]) })
    const metric = `claude_code_${probe}`
    const foreign = `${metric}{tenant="${theirs.tenant}"} or ${metric}{model="${theirs.mark}"}`
    for (const [what, own, others] of [
      ['metrics', `query=${metric}`, `query=${encodeURIComponent(foreign)}`],
      ['logs', 'limit=100', `text=${theirs.mark}`],
      ['traces', `session=${session}`, `trace_id=${theirs.trace}`],
      ['usage', 'limit=100', null],
    ]) {
      const got = await until(ask(`${what}?${own}`), (r) => r.text.includes(mine.mark))
      check(
        `telemetry: ${mine.tenant} reads its own ${what} and no other's`,
        got.text.includes(mine.mark) && sent.every((s) => s === mine || !got.text.includes(s.mark)),
        got.text,
      )
      if (!others) continue
      const none = await ask(`${what}?${others}`)()
      check(
        `telemetry: ${mine.tenant} asks for the ${what} of ${theirs.tenant} and gets nothing`,
        none.json?.available === true && (none.json.series_total ?? none.json.returned) === 0,
        none.text,
      )
    }
    const linked = await ask(`traces?session=${session}&group=trace`)()
    check(
      `telemetry: ${mine.tenant} finds one trace of a session id that three tenants use`,
      linked.json?.count === 1 && linked.json.traces[0].trace_id === mine.trace,
      linked.text,
    )
  }
  const key = compose('exec', '-T', 'observe-ai', 'cat', '/tokens/phoenix-read').stdout.trim()
  const change = { headers: bearer(key), body: { name: probe } }
  const refused = await call('PHOENIX', '/v1/projects', change)
  check("phoenix: the dashboard's key cannot change anything", refused.status === 403, refused.text)
}

async function boards() {
  const grafana = { headers: basic('admin', env.GRAFANA_PASSWORD) }
  await until(
    () => call('GRAFANA', '/api/health'),
    (r) => r.status === 200,
  )
  for (const uid of ['observe-metrics', 'observe-logs']) {
    const got = await until(
      () => call('GRAFANA', `/api/datasources/uid/${uid}/health`, grafana),
      (r) => r.status === 200,
      60,
    )
    check(`grafana: reads ${uid}`, got.status === 200, got.text)
  }
  const boards = () => call('GRAFANA', '/api/search?type=dash-db', grafana)
  const found = await until(boards, (r) => running || r.text.includes('own-board'), 40)
  check(
    'grafana: dashboards are there',
    ['observe-usage', 'observe-node'].every((u) => found.text.includes(u)),
    found.text,
  )
  if (!running)
    check('grafana: reads GRAFANA_DASHBOARDS_DIR', found.text.includes('own-board'), found.text)
  check('grafana: no password, no answer', (await call('GRAFANA', '/api/search')).status === 401)
  const elastic = { headers: { ...basic('elastic', env.ELASTIC_PASSWORD), 'kbn-xsrf': 'true' } }
  const saved = await until(
    () => call('KIBANA', '/api/saved_objects/_find?type=dashboard', elastic),
    (r) => r.json?.total >= 4,
    100,
  )
  check('kibana: dashboards are there', saved.json?.total >= 4, saved.text)
  check(
    'kibana: no password, no answer',
    (await call('KIBANA', '/api/saved_objects/_find?type=dashboard')).status === 401,
  )
}

function cleanUp() {
  if (keep)
    return console.log(`left running: docker compose --env-file ${envFile} … down -v removes it`)
  compose('down', '-v', '--remove-orphans')
  rmSync(dir, { recursive: true, force: true })
}
process.on('SIGINT', () => {
  cleanUp()
  process.exit(130)
})

try {
  if (!running) {
    const up = compose('up', '-d', '--quiet-pull')
    if (up.status !== 0) throw new Error(up.stderr.slice(-2000))
  }
  const sent = send()
  const tokens = dashboard()
  await Promise.all([
    sent.then(metrics),
    sent.then(logs),
    sent.then(traces),
    boards(),
    Promise.all([tokens, sent]).then(([held]) => telemetry(held)),
  ])
} catch (err) {
  check('the stack runs', false, err?.stack ?? err)
} finally {
  cleanUp()
}
console.log(failed ? `${failed} checks failed` : 'all checks passed')
process.exitCode = failed ? 1 : 0
