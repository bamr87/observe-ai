// Prometheus metrics. Tenant ids are labels; nothing an event said ever is.

import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from '@prometheus-io/client'

export function createMetrics() {
  const registry = new Registry()
  collectDefaultMetrics({ register: registry, prefix: 'observe_ai_' })
  const counter = (name: string, help: string, labelNames: string[]) =>
    new Counter({ name: `observe_ai_${name}`, help, labelNames, registers: [registry] })
  const gauge = (name: string, help: string, labelNames: string[]) =>
    new Gauge({ name: `observe_ai_${name}`, help, labelNames, registers: [registry] })

  return {
    registry,
    requests: new Histogram({
      name: 'observe_ai_http_request_duration_seconds',
      help: 'Time to answer an HTTP request',
      labelNames: ['method', 'permission', 'status'],
      buckets: [0.005, 0.025, 0.1, 0.5, 1, 5],
      registers: [registry],
    }),
    events: counter('events_ingested_total', 'Events stored', ['tenant']),
    rejected: counter('events_rejected_total', 'Events refused', ['tenant', 'reason']),
    redactions: counter('redactions_total', 'Values masked before storage', ['tenant']),
    authFailures: counter('auth_failures_total', 'Requests with a bad credential', ['via']),
    pruned: counter('events_pruned_total', 'Events deleted by retention', ['tenant']),
    dbBytes: gauge('tenant_db_bytes', "Size of the tenant's database", ['tenant']),
    clients: gauge('stream_clients', 'Open event streams', ['tenant']),
    openStores: gauge('open_stores', 'Tenant databases held open', []),
  }
}

export type Metrics = ReturnType<typeof createMetrics>
