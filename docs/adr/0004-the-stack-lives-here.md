# 0004: The stores ship in this repository, for operators only

Status: accepted, 2026-12-29

## Context

Metrics, logs and traces from the same agents already had a home: a collector, Prometheus, Grafana, Elasticsearch, Logstash, Kibana, Filebeat and Phoenix, configured inside the repository that happened to need them first. Others could not use that without taking the rest of the repository too.

## Decision

- `stack/` holds the compose file and all configuration. Parts are chosen with compose profiles. The dashboard runs without any of them.
- Every service has a generated password. The stores are not published; people reach them through Grafana, Kibana and Phoenix.
- Credentials are masked on every path in: at the collector for metrics and traces, in Logstash for all logs.
- A tenant's name becomes a label, a data stream and a project. This sorts the data. It does not wall it off: the sender's word is taken for it, and each page shows all tenants.

## Consequences

- `stack/smoke.mjs` can prove the whole of it, and does so in CI.
- Tenants use the dashboard. Only operators get the store pages.
- The masking rules exist three times, in TypeScript, Ruby and the collector's syntax. One set of samples tests all three.
- Some of the stores have licenses that limit hosting them for others. The [operations guide](../OPERATIONS.md#licenses-of-the-stores) says which.
- Tenants read their own metrics, logs and traces through the server, at `/api/telemetry`, which knows whose token it is. For the name on that data to be proven as well, telemetry has to come in through the server too. That is on the [roadmap](../ROADMAP.md).
