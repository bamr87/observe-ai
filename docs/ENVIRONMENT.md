# Environment Variables

Every environment variable the project reads. The compose stack has more of its own, for the parts beside the dashboard: `stack/compose.yml` shows each one with its default, and [OPERATIONS.md](OPERATIONS.md) explains those that matter.

## Hook CLI

Read by `hooks/scripts/lib/config.mjs` each time a hook or command runs. Set them in your shell profile or in the `env` section of Claude Code's settings.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OBSERVE_AI_AGENT_CLASS` | `claude-code` | Which agent class the CLI dispatches through: `claude-code`, `codex`, or anything else (falls back to the `unknown` lib). |
| `OBSERVE_AI_PROJECT_SLUG` | *(unset)* | Override the project slug the CLI reports on each event. |
| `OBSERVE_AI_NOTIFICATION_ON_EVENTS` | *(unset — defaults to `Notification`)* | Comma-separated hook events that trigger the notification bell. Empty string (`""`) disables bells entirely. Claude Code's `Notification` hook fires by default; Codex has no equivalent, so Codex users must opt in (e.g. set to `Stop` to fire on turn end). |
| `OBSERVE_AI_ALLOW_LOCAL_CALLBACKS` | `all` | Comma-separated allowlist of server-initiated callbacks the CLI will execute. `all` permits every known handler. |
| `OBSERVE_AI_API_BASE_URL` | *(derived from `OBSERVE_AI_SERVER_PORT`)* | Full URL of the server API (e.g. `http://remote:4990/api`). Overrides the auto-started local Docker server. |
| `OBSERVE_AI_TOKEN` | *(local pair)* | The token events are sent with. Needed when `OBSERVE_AI_API_BASE_URL` is another machine. |
| `OBSERVE_AI_TOKEN_FILE` | *(unset)* | A file that holds the token, instead of the variable. |
| `OBSERVE_AI_LOG_LEVEL` | `warn` | CLI log level: `error`, `warn`, `info`, `debug`, `trace`. |
| `OBSERVE_AI_LOGS_DIR` | `<data root>/logs` | Directory where the CLI writes logs. |
| `OBSERVE_AI_HOOK_STARTUP_TIMEOUT` | `30000` | Ms the `hook-autostart` command waits for the server to become healthy after starting it. |
| `OBSERVE_AI_LOCAL_DATA_ROOT` | `$CLAUDE_PLUGIN_DATA` (plugin) / `~/.observe-ai` (else) | Root directory for data, logs and the server-port file. The server's data directory is `<root>/data`. |

## Server runtime

Read by `app/server/src/config.ts`. The CLI sets them when it starts the server for you.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OBSERVE_AI_SERVER_PORT` | `4990` | HTTP + WebSocket port the server listens on. |
| `OBSERVE_AI_BIND` | `127.0.0.1` | Host interface the server is published on. Set to `0.0.0.0` for LAN access, and then set `OBSERVE_AI_PUBLIC_URL` too. Tokens cross the network readable unless a proxy adds TLS. In docker it's the host side of the `-p` mapping; in local/dev it's the server's listen host. |
| `OBSERVE_AI_CORS_ORIGINS` | *(unset — loopback origins only)* | Comma-separated origin allowlist for the browser API **and the WebSocket handshake**. Unset allows only loopback origins (the client is served same-origin, so this covers normal use). `*` allows any origin (opt-in). A WebSocket request with no `Origin` header (non-browser client) is always allowed. |
| `OBSERVE_AI_BIND_HOST` | `127.0.0.1` | The interface the server listens on. `127.0.0.1` unless set; the image sets `0.0.0.0`, and there the published port is the boundary. |
| `OBSERVE_AI_DATA_DIR` | `/data` in the image, else `<data root>/data` | Holds `control.db`, `tenants/<id>/observe.db`, `deleted/` and, on a server that was not started by the CLI, `operator-token`. |
| `OBSERVE_AI_HOST_DATA_DIR` | *(set by CLI)* | The same directory as the host sees it. Shown to operators. |
| `OBSERVE_AI_PUBLIC_URL` | *(unset)* | The address people open, such as `https://observe.example.com`. The server then answers to that host name; `https` also turns on Secure cookies and HSTS. |
| `OBSERVE_AI_ALLOWED_HOSTS` | *(unset)* | More host names to answer to, comma-separated. Loopback, IP addresses and the public URL's host always work. |
| `OBSERVE_AI_TRUST_PROXY` | *(unset)* | `1` believes `X-Forwarded-For` and `X-Forwarded-Proto`. Only behind your own proxy. |
| `OBSERVE_AI_MAX_BODY_BYTES` | `10485760` | Largest event. Every other request may have 1 MB, and sign-in 4 KB. |
| `OBSERVE_AI_MAX_CONNECTIONS` | `2048` | Connections open at once, live streams included. |
| `OBSERVE_AI_MAX_STREAMS_PER_TENANT` | `200` | Live streams one tenant may have open. Each open dashboard tab is one. |
| `OBSERVE_AI_MAX_OPEN_STORES` | `64` | Tenant databases held open at once. |
| `OBSERVE_AI_OFFLINE` | *(unset)* | `1` never fetches anything from the internet. Costs then use the cached price list. |
| `OBSERVE_AI_TIMEZONE` | the server's own | The time zone of `/api/insights`: its times, and where a day begins. An IANA name such as `Europe/Berlin`; the server does not start with a name it does not know. A container's own zone is usually UTC. |
| `OBSERVE_AI_HOST_NAME` | `local` | What `/api/insights` calls the machine of a session whose directory matches none of the tenant's `hosts`. |
| `OBSERVE_AI_CLIENT_DIST_PATH` | derived | Path to the built React client (`app/client/dist`). Empty in dev runtime (Vite serves the client). |
| `OBSERVE_AI_ALLOW_DB_RESET` | `backup` | Admin reset policy: `allow` (wipe without backup), `backup` (snapshot the DB then wipe), `deny` (refuse). |
| `OBSERVE_AI_SHUTDOWN_DELAY_MS` | `0`; the CLI sets `30000` | Milliseconds without a connected client before the server stops itself. `0` never does. |
| `OBSERVE_AI_LOG_LEVEL` | `info` | Server log level. Same values as the CLI variable. |

## Session insights

`/api/insights/*` works out what sessions did, cost and wait for. Two of its settings belong to a tenant, because they describe that tenant's machines and repositories. An admin of the tenant changes them with `PATCH /api/tenant/settings`; both are empty at first.

| Setting | Example | Purpose |
| --- | --- | --- |
| `hosts` | `{"mac": "/Users/"}` | Names a machine by how the paths on it begin. Every other session is on `OBSERVE_AI_HOST_NAME`. |
| `repositories` | `{"shop": ["shop-review"]}` | Repositories whose subdirectories count as the repository itself, each with the other names it is checked out under. A directory under its `projects/` still counts as a repository of its own. Without this a session belongs to the last part of its directory. |

## Transcript stats

Reads the agents' own transcripts to show token use, models and cost estimates per prompt and per agent. Prices come from `models.dev` and are cached for a day in `<data dir>/models-dev.json`. A tenant also needs its transcript setting. Only an operator can turn it on, and for one tenant only: the server has one set of transcript directories, and whoever may read them can read all of them. The local tenant has it.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OBSERVE_AI_TRANSCRIPT_STATS` | `1` | Enables the `/api/sessions/:id/transcript-stats` route and (in docker mode) bind-mounts each agent class's session dir read-only. Set to `0` to disable. Surfaced on `/api/health` as `transcriptStatsEnabled` so the client can skip the round-trip when off. |
| `OBSERVE_AI_TRANSCRIPT_CLAUDE_HOST_BASE` | `~/.claude/projects` | Host path to Claude Code's session jsonls. Override when Claude is installed in a non-standard location. |
| `OBSERVE_AI_TRANSCRIPT_CLAUDE_CONTAINER_BASE` | `/host/.claude/projects` | Fixed container-side mount point for the Claude bind mount. Rarely needs overriding — the server's path resolver looks for exactly this prefix. |
| `OBSERVE_AI_TRANSCRIPT_CODEX_HOST_BASE` | `~/.codex/sessions` | Host path to Codex's rollout jsonls. Override when Codex is installed in a non-standard location. |
| `OBSERVE_AI_TRANSCRIPT_CODEX_CONTAINER_BASE` | `/host/.codex/sessions` | Fixed container-side mount point for the Codex bind mount. |

In `docker` runtime the CLI populates these from the resolved host paths and mounts each directory read-only. In `local` / `dev` runtime the server reads transcripts directly from the host paths, so the `_CONTAINER_BASE` pair is left empty. Missing host directories are silently skipped — a user without Codex installed doesn't need to clear the codex env vars.

## Telemetry stores

What `/api/telemetry` reads, for the tenant that asks. `stack/compose.yml` sets all of them. Without an address, or while nothing answers there, that part of the answer is `{"available": false, "reason": …}` and the rest of the server is not affected.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OBSERVE_AI_PROMETHEUS_URL` | *(unset)* | Prometheus. It has no sign-in, so only the network protects it. |
| `OBSERVE_AI_ELASTICSEARCH_URL` | *(unset)* | Elasticsearch. |
| `OBSERVE_AI_ELASTICSEARCH_USER` | `observe_reader` | An account that can only read `logs-observe.*`. |
| `OBSERVE_AI_ELASTICSEARCH_PASSWORD` | *(unset)* | Its password. The stack passes `LOGS_READER_PASSWORD`. |
| `OBSERVE_AI_PHOENIX_URL` | *(unset)* | Phoenix. |
| `OBSERVE_AI_PHOENIX_KEY` | *(unset)* | An API key of a Phoenix viewer. |
| `OBSERVE_AI_PHOENIX_KEY_FILE` | *(unset)* | A file that holds the key instead. It is read at each request, because the stack writes it after the server has started. |

## Docker / runtime selection

Controls where and how the server runs.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OBSERVE_AI_RUNTIME` | `docker` | How to run the server: `docker` (container), `local` (node subprocess), `dev` (vite dev server + local node). |
| `OBSERVE_AI_RUNTIME_DEV` | *(set by CLI)* | Internal flag (`1` or empty) so the server knows it's running under `dev`. Don't set this manually. |
| `OBSERVE_AI_DEV_CLIENT_PORT` | `5174` | Port the Vite dev server listens on in `dev` runtime. |
| `OBSERVE_AI_DOCKER_IMAGE` | `ghcr.io/bamr87/observe-ai:v<version>` | Override the Docker image tag. Useful for testing local builds. |
| `OBSERVE_AI_DOCKER_CONTAINER_NAME` | `observe-ai` | Name of the managed Docker container. |
| `OBSERVE_AI_SELINUX_RELABEL` | `auto` | Whether docker bind mounts carry the SELinux `z` relabel option so the container can access them on SELinux hosts (fixes `SQLITE_CANTOPEN` on startup — issue #20). `auto` detects SELinux via `/sys/fs/selinux` (never emitted on non-SELinux systems or Docker Desktop/Mac/Windows/WSL). Set `off` to disable (e.g. to avoid relabeling `~/.claude`/`~/.codex` transcript dirs), or `on` to force. |

## Test harness / external

Rarely user-set.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OBSERVE_AI_TEST_SKIP_PULL` | *(unset)* | When `1`, skips `docker pull` in the fresh-install test harness. Not for normal use. |
| `CLAUDE_PLUGIN_DATA` | *(set by Claude Code)* | The plugin data directory path; set by the Claude Code plugin loader. The CLI checks for its presence to detect plugin mode. |

## Collectors

| Variable | Default | Purpose |
| --- | --- | --- |
| `OBSERVE_AI_URL` | `http://127.0.0.1:4990` | The server. |
| `OBSERVE_AI_TOKEN`, `OBSERVE_AI_TOKEN_FILE` | *(needed)* | An `ingest` token. |
| `OBSERVE_AI_READ_TOKEN`, `OBSERVE_AI_READ_TOKEN_FILE` | *(needed by the digest)* | A `viewer` token. |
| `OBSERVE_AI_MEMBER_TOKEN`, `OBSERVE_AI_MEMBER_TOKEN_FILE` | *(needed by names)* | A `member` token. |
| `DIGEST_MODEL` | *(needed by the digest)* | The model's name on the model server. |
| `DIGEST_MODEL_URL` | `http://127.0.0.1:11434` | An Ollama server. In the stack: `http://host.docker.internal:11434`. |
| `DIGEST_STATE` | `digest-state.json` | Where the digest keeps its place. |
| `GROK_BOT_DIR` | `~/.grokbot` | Where Grok Bot keeps its files. |
| `GROK_BOT_STATE` | `~/.observe-ai/grok-bot.json` | Where the collector keeps its place. |
| `NAMES_KEY` | `observe` | The metadata key that names writes under. `--key` wins. |
| `NAMES_STATE` | `~/.observe-ai/names` | The journal of names, for `--undo`, and the sessions it is done with. |
| `PHOENIX_URL` | `http://127.0.0.1:4994` | Where evaluate finds Phoenix. |
| `PHOENIX_API_KEY`, `PHOENIX_API_KEY_FILE` | *(needed in the stack)* | A Phoenix key, or `PHOENIX_ADMIN_SECRET`. |
| `EVALUATE_PROJECT` | `default/claude-code` | The Phoenix project: `<tenant>/<service>`. |
| `EVALUATE_WINDOW` | `24h` | How far back to read: hours or days, at most `30d`. |
| `EVALUATE_MAX_SPANS` | `5000` | Read no more spans than this. |
| `EVALUATE_IDENTIFIER` | `observe-ai` | Marks these verdicts. A run replaces those with the same identifier. |
| `EVALUATE_CONTEXT_WINDOWS` | `{"*": 1000000}` | Context windows in tokens by model, as JSON. `*` is every other model. |
| `EVALUATE_PRESSURE_HIGH`, `EVALUATE_PRESSURE_OVERFLOW` | `0.6`, `0.9` | The parts of the window from which pressure is high, and overflow. |
| `EVALUATE_THRASH_COMPACTIONS` | `3` | This many compactions in a session are failing. |

Each `EVALUATE_` setting has a flag of the same name, such as `--max-spans`, which wins. In the stack, `.env` passes on `EVALUATE_PROJECT` and `EVALUATE_CONTEXT_WINDOWS`; give the others as flags.
