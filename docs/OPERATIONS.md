# Operations

How to run Observe AI for other people. For your own machine, the plugin does all of this.

## Start

```bash
cd stack
./init.sh metrics logs traces
docker compose up -d
```

`init.sh` writes `stack/.env`: the parts to run, and a generated password for each service. Keep that file; it is the only copy. Run `init.sh` again with other parts to change them. Passwords that exist are kept.

| Part | Adds | Memory |
| --- | --- | --- |
| always | The dashboard | 1 GB at most |
| `metrics` | Collector, Prometheus, Grafana | about 0.5 GB |
| `logs` | Collector, Elasticsearch, Logstash, Kibana | about 4 GB |
| `traces` | Collector, Phoenix | about 0.5 GB |
| `containers` | Filebeat, which ships the output of labelled containers. It reads the container engine's socket and every container's logs. Needs `logs` | small |
| `node` | node-exporter, for the machine's own CPU, disks and AMD GPU. Needs `metrics` | small |
| `digest` | Session summaries by a model you run | small |

| Page | Address | Sign in with |
| --- | --- | --- |
| Dashboard | <http://localhost:4990> | A token |
| OpenTelemetry | <http://localhost:4991> | `OTLP_TOKEN`, as a bearer token |
| Grafana | <http://localhost:4992> | `admin`, `GRAFANA_PASSWORD` |
| Kibana | <http://localhost:4993> | `elastic`, `ELASTIC_PASSWORD` |
| Phoenix | <http://localhost:4994> | `admin@localhost`, `PHOENIX_PASSWORD` |

Everything listens on this machine only. `node stack/smoke.mjs` starts a throwaway copy, sends data through all of it, reads it back and removes it.

## Serve it to other machines

Put a reverse proxy with TLS in front of the dashboard, and set these in `stack/.env`:

```bash
OBSERVE_AI_PUBLIC_URL=https://observe.example.com
OBSERVE_AI_TRUST_PROXY=1
```

The first makes the server answer to that name, mark cookies `Secure` and send HSTS. The second makes it believe `X-Forwarded-For`; set it only when every request comes through your proxy. The proxy must pass the `Host` header and WebSocket upgrades. With Caddy that is one line: `reverse_proxy 127.0.0.1:4990`.

Leave the other pages on loopback and reach them through SSH or a VPN.

## Tenants and tokens

Sign in as the operator and open **Settings → Tenants**, or use the command line. It works whether or not the server is running:

```bash
alias oai='docker compose exec observe-ai node --import tsx src/cli.ts'
oai tenant create acme --name "Acme"
oai token create --tenant acme --role admin --name "Dana"
oai token create --tenant acme --role ingest --name "build server"
```

| Role | May |
| --- | --- |
| `operator` | Everything, for every tenant |
| `monitor` | Read the server's counters, for Prometheus |
| `admin` | Read, change and delete the tenant's data, manage its tokens, retention and masking, and start, stop and restart the jobs that a machine allows |
| `member` | Read, rename or label sessions, and acknowledge or mute alerts |
| `viewer` | Read |
| `ingest` | Send events, and nothing else |
| `machine` | Report on one [machine](MACHINES.md), and nothing else |

Each tenant has limits, which an operator sets under **Settings → Tenants → Limits**. 0 is no limit.

| Limit | Default |
| --- | --- |
| Events a minute | 6,000 |
| Bytes a minute | 256 MB |
| Storage | 10 GB. When it is full, nothing more is stored until something is deleted |
| Changes a minute, such as renames and deletes | 300, for every tenant |

A tenant that deletes all its data gets a backup first, which its storage limit does not count. It keeps one, so plan the disk for twice the limit.

A token is shown once. Suspending a tenant stops its tokens at once and keeps its data. Deleting one moves its data to `/data/deleted`; remove it there when you are sure.

## Connect a machine

Install the plugin, then set these where Claude Code runs. A machine with this address does not start a server of its own.

```bash
OBSERVE_AI_API_BASE_URL=https://observe.example.com/api
OBSERVE_AI_TOKEN_FILE=/home/dana/.config/observe-ai/token   # an ingest token
```

For metrics, logs and traces, point Claude Code's own telemetry at the collector:

```bash
CLAUDE_CODE_ENABLE_TELEMETRY=1
OTEL_METRICS_EXPORTER=otlp
OTEL_LOGS_EXPORTER=otlp
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4991
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer <OTLP_TOKEN>"
OTEL_RESOURCE_ATTRIBUTES=tenant.id=acme
```

Traces also need `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1` and `OTEL_TRACES_EXPORTER=otlp`. The tenant becomes a Prometheus label (`tenant`), an Elasticsearch data stream (`logs-observe.claude-acme`) and a Phoenix project (`acme/claude-code`).

A container's output joins the logs when it carries the label `ai.observe.project`. `ai.observe.repo`, `ai.observe.stack` and `ai.observe.tenant` add to it. `LABEL_PREFIX` changes the prefix, for containers that already carry labels.

To show the machine itself, with its load, services, containers and alerts, see [Machines](MACHINES.md).

## Read telemetry through the dashboard

A token that may read also reads its own tenant's metrics, logs and traces, at the dashboard's address. Nothing else has to be published.

| Request | Answers |
| --- | --- |
| `GET /api/telemetry/usage` | Sessions, tokens, cost and events of Claude Code. `window` is `1h`, `24h` or `7d` |
| `GET /api/telemetry/metrics` | PromQL in `query`, over `claude_code_*` metrics. `start`, `end` and `step` make it a range |
| `GET /api/telemetry/logs` | Log lines, newest first. Filters: `repo`, `run`, `trace`, `session`, `event`, `level`, `text`, `since`, `until` |
| `GET /api/telemetry/traces` | Traces, or spans with `trace_id` or `session`. `slowest=true` sorts them, and `session` with `group=trace` lists the traces of one session |

```bash
curl -G -H "Authorization: Bearer $TOKEN" http://localhost:4990/api/telemetry/metrics \
  --data-urlencode 'query=sum by (model) (increase(claude_code_token_usage_tokens_total[24h] anchored))'
```

An answer covers at most 30 days, 200 series, 100 log lines and 50 spans. Each store has ten seconds, and a tenant may have four questions open at once. A part that is not running answers `{"available": false, "reason": …}`.

Telemetry without a valid tenant name is filed under `default`, and so are CI logs and unlabelled containers. Whoever reads the tenant `default` reads those.

Deleting a tenant leaves its telemetry in the stores until its time is up. A new tenant with the same id would read it, so choose another id.

## Session summaries

Set `DIGEST_MODEL` in `stack/.env` to a model that an Ollama server has, and `DIGEST_MODEL_URL` if it is not on this machine. Then add the `digest` part. It covers one tenant, `DIGEST_TENANT`, and files a `SessionDigest` event in each session.

Prompts and commands go to that model, so use one that you run yourself. With rootless Podman a container often cannot reach a service on the host. If the digest's log shows `UND_ERR_CONNECT_TIMEOUT`, give it an address on your network.

## Readable names

The hooks file a session under its folder's name and call it `<branch>:<id>:claude`. `collectors/names.mjs` works out better names from what the server recorded: the repository as the project, the first prompt as the title, a task for each subagent, and the repository, pull requests and issues in the session's metadata. Run it on the machine where the agents work, because it asks git there. It is not for the container. It needs Node.js 24 and a `member` token.

```bash
export OBSERVE_AI_URL=https://observe.example.com
export OBSERVE_AI_MEMBER_TOKEN_FILE=~/.config/observe-ai/member-token
node collectors/names.mjs                    # a preview: nothing is written
node collectors/names.mjs --apply --changed  # write; only sessions with something new
node collectors/names.mjs --runs             # what it wrote before
node collectors/names.mjs --undo <run>       # put a run back; add --apply to write
```

A name or project that a person chose is left alone. So is a session that is still running and has no name yet. `--parts` limits a run to `projects`, `titles`, `agents` or `metadata`, and adds `unassigned`, which files the sessions that have no project. `--window` reaches back `24h`, `7d`, `30d` or `all`. `--help` lists the rest.

Titles hold words from prompts, so the journal in `~/.observe-ai/names` does too. It is readable by you only. A tenant that keeps no text gets no titles. Use one `NAMES_STATE` directory for each tenant.

## Verdicts on traces

`evaluate` reads the last day's Claude Code traces and writes a verdict onto each span and session in Phoenix: whether a tool call or a request failed, how full the context window was, how much came from the cache, and whether the session was healthy. These are plain rules, with no model. A second run replaces the first one's verdicts.

```bash
docker compose run --rm evaluate --project acme/claude-code --dry-run
docker compose run --rm evaluate --project acme/claude-code
```

Models are taken to have a context window of 1,000,000 tokens. Set `EVALUATE_CONTEXT_WINDOWS` in `stack/.env` for smaller ones, for example `{"*": 200000, "qwen3-8b": 32768}`. `--help` lists the thresholds. Without the stack, run `node collectors/evaluate.mjs` with `PHOENIX_URL` and `PHOENIX_API_KEY`.

Both commands run once and stop. Neither is on a schedule.

## Back up and restore

```bash
oai backup /data/backups/$(date +%F)
docker compose cp observe-ai:/data/backups ./backups
```

This is safe while the server runs. To restore, stop the server and put `control.db` and `tenants/` from the backup into the data volume. Tokens are part of the backup, as hashes.

The stores have their own volumes. They hold telemetry with an end date: metrics 90 days or 2 GB (`METRICS_RETENTION`, `METRICS_MAX_SIZE`), logs 14 to 90 days by kind (`LOGS_RETENTION`), traces 90 days (`TRACES_RETENTION_DAYS`).

## Upgrade

Take a backup, read [CHANGELOG.md](../CHANGELOG.md), then:

```bash
git pull
docker compose build --pull && docker compose up -d
```

Set `OBSERVE_AI_IMAGE` to a published version to skip the build. Versions of the stores are the defaults in `stack/compose.yml`; each can be set in `.env`.

## Watch it

`/metrics` answers to a `monitor` token. With the `metrics` part, Prometheus is already reading it, and three alerts are defined in `stack/prometheus/rules.yml`: a target is down, events are refused, and many bad credentials. Grafana shows them. Nothing sends them anywhere until you connect a contact point.

## Limits to plan for

- One server process per data directory. SQLite has one writer, so this scales by a bigger machine and by separate installations, not by replicas.
- The server keeps 64 tenants' databases open at once and opens others on demand.
- Measured in December 2026 on one desktop (Ryzen 9, NVMe disk) with one tenant of 500,000 events, 1.1 GB: about 1,900 events of 1 KB stored each second, session lists in 15 to 80 ms, a page of 2,000 events in 10 ms. `node stack/smoke.mjs` proves function, not load, and nobody has measured many tenants at once.
- A session's events come in pages of at most 2,000, or about 4 MB. The dashboard loads all of them, so a very long session takes the browser's memory.

## Use it as a submodule

The repository does not assume where it is checked out, and nothing outside it is needed.

```bash
git submodule add https://github.com/bamr87/observe-ai.git projects/observe-ai
```

Keep settings of your own out of the submodule: write the environment file elsewhere with `ENV_FILE=<path> ./init.sh …` and start with `docker compose --env-file <path> -f projects/observe-ai/stack/compose.yml up -d`. `OBSERVE_AI_NETWORK` names the network. The services answer there to plain names such as `prometheus`, so do not join it to a network that has those names already. `compose.expose.yml` publishes Prometheus, Elasticsearch and the log intakes on loopback for tools that query them.

These settings take what is yours from outside the checkout:

| Setting | What it takes |
| --- | --- |
| `SCRAPE_CONFIG_DIR` | A folder of Prometheus scrape jobs: each `*.yml` holds a `scrape_configs:` list. The job names `observe-ai`, `agents` and `node` are taken |
| `GRAFANA_DASHBOARDS_DIR` | A folder of Grafana dashboards. They use the data sources `observe-metrics` and `observe-logs` |
| `LOGS_RETENTION` | Days to keep a kind of log, such as `claude=30 journal=7`. The kinds are `actions`, `app`, `claude`, `container`, `journal` and `triage` |
| `LABEL_PREFIX` | The prefix of the container labels that you already use |
| `OBSERVE_AI_PORT`, `OTLP_HTTP_PORT`, `GRAFANA_PORT`, `KIBANA_PORT`, `PHOENIX_PORT` | The ports, when other programs already know an address |

Folders are absolute paths, or relative to `stack/`. For more, such as another network, add a compose file of your own with a second `-f`; it can change any service.

## Licenses of the stores

Observe AI is MIT. The programs that `stack/` starts are not part of it. As of December 2026, Phoenix is under the Elastic License 2.0, Elasticsearch and Kibana offer that license among others, and Grafana is under the AGPL. The Elastic License does not allow giving third parties the software as a hosted service. Running the stack for your own organization is fine. Before you sell access to these pages, get legal advice, or leave the parts out: the dashboard does not need them.
