# Observe AI

See what your coding agents do, as they do it, and keep a record you can search. Observe AI captures every prompt, tool call and subagent from Claude Code, Codex and Hermes, shows them live, and keeps each team's data apart from the next.

It is a fork of [Agents Observe](https://github.com/simple10/agents-observe) by Joe Johnston, with tenants, sign-in and the stores for metrics, logs and traces added. [NOTICE](NOTICE) has the details.

> **Status: 1.0.0-alpha.1.** The fork is tested end to end and has not run in production yet. No image or plugin has been published; build it from this repository.

![A session in the dashboard](docs/assets/dashboard.png)

For the existing XE loopback installation, see [XE collectors and recovery](collectors/xe/README.md). The sidebar includes Machines, Insights, Telemetry and a provider list with the last observed activity. During a temporary XE review, Sensitive data lists flagged events and shows original source text when available. Session usage distinguishes cached input from the total processed on each request. The Ollama timeline links local Qwen requests to Phoenix spans and distinguishes digest batches from direct access logs. The [session digest](http://127.0.0.1:4982/) shows the review queue, repeated work and token counts by caller. Open it in the same browser used to sign in to the local dashboard.

## Three ways to run it

| You want | Use | You get |
| --- | --- | --- |
| To see your own agents on your own machine | The plugin | The dashboard, started for you and signed in |
| To serve a team, or several | `stack/`, dashboard only | One server, a tenant per team, a token per person and machine |
| Metrics, logs and traces as well | `stack/` with more parts | Prometheus, Grafana, Elasticsearch, Kibana and Phoenix beside it |

### On your own machine

You need Docker or Podman, Node.js 24, Bash, and Claude Code 2.1.335 or later. An older Claude Code works, but warns about hook events that it does not know.

```bash
claude plugin marketplace add bamr87/observe-ai
claude plugin install observe-ai
claude
```

Type `/observe` in Claude Code. It opens the dashboard at <http://localhost:4990>, already signed in. `/observe status`, `start`, `stop`, `restart`, `logs` and `debug` look after the server.

Data stays on your machine, in `~/.observe-ai` or Claude Code's own plugin directory.

### For a team

```bash
git clone https://github.com/bamr87/observe-ai.git
cd observe-ai/stack
./init.sh metrics logs traces      # or only the parts you want
docker compose up -d
docker compose exec observe-ai cat /data/operator-token
```

Open <http://localhost:4990>, sign in with that token and create a tenant. [docs/OPERATIONS.md](docs/OPERATIONS.md) covers the rest: serving it over HTTPS, connecting machines, backups and upgrades.

## What it does

- **Live sessions.** Tool calls, prompts, subagents and results arrive as they happen, in one stream you can filter and search.
- **Tenants.** Each has a database file of its own. A person or machine holds a token for one tenant and one role.
- **Care with secrets.** Values shaped like credentials are masked before anything is stored. A tenant can choose to keep no text at all.
- **Limits.** Events expire after 90 days unless you say otherwise. Operators set a rate and a size per tenant.
- **A record of use.** Sign-ins and administrative changes go to an audit log. Prometheus can read the server's counters.
- **Token use and cost**, per session and per agent.
- **The machines they run on.** Load, GPUs, disks, alerts, services and containers of each machine, and a restart button for the jobs that the machine's own file allows. [docs/MACHINES.md](docs/MACHINES.md) shows how.

## Explore sessions

Open the dashboard home page and press `/` to search. Combine words from the session name, ID, project, agent class or recorded working directory. The project, agent, state and time filters work across **Constellation**, **List** and **Heat map**. Back restores the current search in the same tab. Search terms stay in memory. The selected view, palette and time window are saved per tenant.

| Where | What to try |
| --- | --- |
| Constellation | Hover a star or a ranked session to highlight its project. Click a project circle to filter. Select a star or press Enter for a preview, then Escape to return. Use the arrow beside a session to open it directly. Drag to pan, scroll to zoom around the pointer and double-click to fit. The toolbar also pauses motion and toggles labels and the session panel. |
| Star legend | Size represents lifetime events. Switch color between logarithmic window event volume and recent activity with a configurable decay time. Dots represent up to six additional agents. The tooltip gives the full agent count. An open session can be idle. |
| List | Select a heading or reverse the order to compare lifetime and window events, agent counts, names and dates. Strips share a time axis and scale across the fetched sessions. |
| Heat map | Compare raw events, prompts, tool starts or failures by project, session or provider set. Each session belongs to one set even if it used multiple providers. Select a colored cell to pin the interval and rank contributing sessions. Choose **Resume live** to release it. |
| Sidebar and project | Search project names or sort by session count. Within a project find sessions and use the time strip to jump by last activity or start time. |
| Event stream | Search with the existing event filters. The strip counts visible rows after grouping and filtering. A colored bin jumps to its earliest match and pauses auto-follow. Browsers with CSS Custom Highlight support also highlight literal matches in rendered text. |

The explorer includes up to 1,000 recently active sessions over 30 minutes to 90 days and displays a notice at the cap. The map divides that rolling period into 24 equal intervals displayed in local time. Color uses a logarithmic scale so small counts remain visible. Hover for exact counts. A tool start counts a recorded `PreToolUse`, a failure counts `PostToolUseFailure` and a prompt counts `UserPromptSubmit`. Providers that omit these hooks can have events with no tool starts or prompts. Event totals can differ from the deduplicated stream. A time strip within a project, session or review spans the visible results there.

The interaction design draws on [Jaeger's search and trace navigation](https://github.com/jaegertracing/grafana-plugin/blob/main/docs/adr/0001-jaeger-ui-in-grafana.md) and [Grafana's heat map controls](https://github.com/grafana/grafana/blob/main/docs/sources/visualizations/panels-visualizations/visualizations/heatmap/index.md). The client reuses React, Zustand, TanStack Query, TanStack Virtual, Lucide and the existing SVG simulation.

## Review sensitive data on XE

During an active [local review](collectors/xe/README.md#temporary-sensitive-data-review), the sidebar badge counts **open high-priority groups**. The page retains the total flagged event count. Start with High priority and select Open. Search by event ID, tool, project, session, provider or detector reason. Select a heat map cell to narrow results by agent, project or tool.

Repeated exact values share a group across sessions. The review also includes tool calls, individual events and summaries of likely benign rules when a value cannot be identified. A single event can contribute several findings. Priority cards can overlap in event counts. Choose an occurrence, then **Inspect original** to see the source text and jump to a highlighted match where available. Originals are excluded from the list and metadata search.

Use **Reviewed**, **Confirmed**, **Dismissed** or **Remediated** to record a decision for the whole group. A newer occurrence reopens it. Marking a finding remediated does not revoke a key or edit the source. The exposure panel distinguishes exact matches in a saved event payload, observed local model activity and log download requests. It cannot establish external disclosure, credential validity or misuse.

## How it fits together

```text
 agent hooks ──────────► dashboard server ──► one SQLite file per tenant
 (Claude Code, Codex,          ▲
  Hermes, Grok Bot)            │ session summaries
                            digest ◄── a model on your network

 OpenTelemetry ─► collector ─┬─ metrics ─► Prometheus ───┬─► Grafana
                             ├─ events ──► Logstash ─► Elasticsearch ─► Kibana
 containers, CI, journals ───┼───────────────┘
                             └─ traces ──► Phoenix

 machines (twindash) ── state and alerts ──► dashboard server
                    ◄── allowed requests ───
```

| Path | What is there |
| --- | --- |
| [`app/server/`](app/server) | The API, storage and access control: TypeScript, Hono, SQLite |
| [`app/client/`](app/client) | The dashboard: React |
| [`hooks/`](hooks), [`skills/`](skills) | What runs beside the agent, and the `/observe` commands |
| [`stack/`](stack) | The compose file and the configuration of every store |
| [`collectors/`](collectors) | Programs beside the server. `digest` and `grok-bot` send events, `names` gives sessions readable names, `evaluate` judges traces |
| [`machines/`](machines) | `twindash`, the program that watches a machine and reports to the dashboard: Python, no dependencies |
| [`docs/`](docs) | [Operations](docs/OPERATIONS.md), [machines](docs/MACHINES.md), [settings](docs/ENVIRONMENT.md), [security](SECURITY.md), [moving from Agents Observe](docs/MIGRATING.md), [development](docs/DEVELOPMENT.md), [decisions](docs/adr), [roadmap](docs/ROADMAP.md) |

## License

MIT. The services in `stack/` are separate programs with licenses of their own, and some limit offering them to others as a hosted service: see [docs/OPERATIONS.md](docs/OPERATIONS.md#licenses-of-the-stores).
