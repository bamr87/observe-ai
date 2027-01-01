# XE collectors and recovery

This directory contains the Deck installation for an existing single-user review setup. The server listens on loopback port 4990, the local digest on 4982 and Classic on 4981. The Classic container and its database stay in place. Use the Providers tab for the last event time. Stale means 24 hours without recorded activity and can also mean that an agent is idle. The hourly sweep closes sessions idle for seven days at their last activity. A newer event resumes the session, and an older stop cannot end it.

## Existing installation

Run on the host with rootless Podman, SQLite, systemd user services, Python 3 with PyYAML, a signed-in Grok CLI, a read-capable GitHub CLI and the existing collector state under `~/.local/share/agents-observe/codex`. This includes the private viewer and ingest credentials and JSON cursors. Never commit the state directory. Desktop approval uses an existing default-tenant viewer named `codex-local-viewer`. The reporter has its own send-only machine credential and ignores job requests. The shared host runs Prometheus on 9091, Elasticsearch on 9200 and Phoenix on 6006. Podman maps those loopback addresses privately into the container. A connected store can have zero results for this tenant.

From the clean review tag, build and deploy with the commands below. The deploy script replaces the review container and user units. It stops collectors, creates an online SQLite backup, checks integrity, runs the repair and checks integrity again before starting the replacement. It retains the previous container, unit files and backup. Run only on the existing XE installation. The image uses the project's floating dependencies, so record the built image ID if byte-for-byte identity is needed.

```sh
tag=$(git describe --tags --exact-match HEAD)
podman build --format docker --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" -t "localhost/observe-ai:$tag" .
bash collectors/xe/deploy.sh
```

For rollback stop the XE user services and the new review container. Keep a backup of any new events. Rename the replacement out of the way and restore the saved container name from `observe-ai-review-before-<timestamp>`. The schema additions are nullable. Restore the matching `rollback-<timestamp>` user units and scripts under the local state directory, reload systemd and restart the previous container and services. Restoring the database is a separate decision because it discards newer events. For a full rollback use SQLite's restore command against the matching verified `xe-before-<timestamp>.db` while writers are stopped.

## Coverage and interpretation

- Codex, Copilot, Claude, Kilo, OpenCode and the Classic hook bridge supply native metadata where present. Missing agent identities use provider/type labels. Command details, prompt and response text go through the server's masking pass. Mask flags carry field labels only. Local approvals alone supply no execution output. The separate authorized Grok cloud reader imports available public conversation turns.
- The Grok Build history reader adds prompts for sessions outside the Agent Host feed. Ollama access logs supply endpoint, duration and HTTP status from the last ten minutes at first start and from the cursor thereafter. The access logs contain no request bodies or token counts. Instrumented requests supply additional fields as described below. The model-plane and harness readers import recorded evaluation runs from the local fleet checkout. GitHub Actions polls the latest 50 runs in each of the hub and Observe AI repositories every five minutes. Its working directory is the local checkout used for the query. The remote runner directory is unknown.
- A transcript reference may identify a JSONL file, native database, benchmark record, cloud conversation URI, run URL or container log. Check session metadata for the working directory source. Tool path inference is labeled. The importer leaves missing evidence empty. Work context groups sessions by canonical project. Only explicit native parent references populate the separate parent column.
- For model requests input includes cache reads. Output is separate. Use the Codex request inspector to see visible prompts, tools and reported cache counts. Repeated context can contribute input on many requests. Provider counters cannot identify the precise token count of each visible snippet. Do not add the legacy usage stream to request records. Missing cache and price data stay unknown. Transcript estimates use the API list price when available. XE leaves transcript parsing off.
- The digest reads the default review tenant's SQLite file in read-only mode and uses its own processed-ID database. It requires the dashboard session cookie for the page and summaries. Only masked event excerpts reach the local model. Machine reports and inference telemetry do not recursively generate review work.

## Ollama and Qwen

On XE the host keeps using `http://127.0.0.1:11434`. The tracing service streams requests to Ollama on `127.0.0.1:11435` and records inference completions in the daily Ollama session. It passes through discovery, health checks and model management without recording their bodies. The installed Python needs aiohttp. After deploying the collector files run `bash collectors/xe/route-ollama.sh` to install the Quadlet port override and enable the tracer. This restarts Ollama on first installation. Run it again to restart the tracer after code updates. To return 11434 to Ollama use `bash collectors/xe/route-ollama.sh --restore`. This removes only the dedicated port override and restarts Ollama. Restore the route before rolling back to an image without the tracer.

The digest identifies the source event IDs for each batch it sends to Qwen. Its traffic is labeled **Observe digest**. The digest never summarizes its own Inference events. Other host requests are labeled **Local client**. Each instrumented request carries an opaque ID in its local Ollama URL to prevent duplicate access records. Calls directly to the container through the fleet network or backend port bypass the tracer. The access log collector polls every five seconds for these calls, which only supply endpoint, status and elapsed time. Historical access rows stay as recorded.

The tracer reads native chat, generation and embedding requests, OpenAI-compatible completions, responses and embeddings, and the messages endpoint. It collects visible text up to 32,768 characters per field. Structured system and reasoning fields, images, headers and embedding vectors are excluded. JSON request bodies or individual response lines over 4 MiB pass through without full inspection. Compressed request bodies are forwarded without decoding. Token counts require upstream usage counters. The visible response can be shorter than the output count suggests when a model uses reasoning tokens.

```sh
curl -fsS http://127.0.0.1:11434/api/chat -H 'Content-Type: application/json' -d '{"model":"qwen3-8b-cc","messages":[{"role":"user","content":"Say hello."}],"think":false,"stream":false}'
```

Expand a row to inspect its details and Phoenix trace. The local OTLP collector on port 4318 forwards metadata to the default/ollama project. No prompt, response or error text is sent to Phoenix. The model name is sent only for recognized XE models. The normal dashboard content policy applies to text. Delivery of instrumented observations is best effort during outages and never retries an inference. Check the user service journals for delivery failures. The relay runs independently of the dashboard and forwards even when Observe AI is down.

## Session digest and queue diagnostics

Sign in to [Observe AI](http://127.0.0.1:4990/) and open the [session digest](http://127.0.0.1:4982/) in the same browser with the same hostname. The digest checks the default tenant and read permission through the existing session cookie. A separate browser or a switch from 127.0.0.1 to localhost can require a fresh sign-in. Summaries use masked source excerpts even during a temporary review.

Use **Ollama activity** to compare the last 15 minutes, hour or day. The chart counts requests in 48 equal intervals. The table shows caller, call count, failures, calls with known token totals and the sum of those totals. Dash means unknown. An HTTP success can still contain malformed JSON or miss a required fact. **Repeated batches** groups calls to the digest with identical ordered source event IDs within an Ollama session, including the first attempt. A repeat can be a retry or a replay. Follow the linked request times and original event IDs to see what was sent. **Recent requests** lists up to 12 per caller. Search session summaries by provider, ID or title.

The digest attaches the tenant database read-only. Its own SQLite database holds summaries, facts, completed IDs, failure counters and retry deadlines. A temporary queue rebuilds on startup and indexes new IDs incrementally. Only eligible work hooks count toward progress. A session is reviewed in batches of up to five events. Every fourth successful batch gives priority to older work. Session time bounds come from event timestamps, independent of processing order.

Qwen receives a JSON schema constrained to the selected event IDs. A reply needs a summary and at least one valid fact per event. Invalid batches remain pending and split into individual retries after 15 seconds, one minute, five minutes, then 30 minutes between attempts. Ready work can proceed during these delays. Connection failures back off to two minutes. The invalid reply and transport counters start when this version is installed. Previously stored summaries are retained. A processor mismatch stops startup to protect history.

The authenticated `/api/operations?minutes=60` view on 4982 serves counts and links without message text. The loopback `/metrics` endpoint exposes pending and deferred events, batch counters and the last success time in Unix seconds. A stalled scan returns HTTP 503 on `/health`. The service can remain healthy while an upstream model is unavailable. Check the worker state and last success together.

For a digest-only update, run `bash collectors/xe/deploy-digest.sh` from a clean tagged checkout. It verifies backups of both databases, replaces only the digest program and page, then checks health. Rollback uses the previous files in `~/.local/share/agents-observe/rollback-digest-<timestamp>/`. Stop the user service, restore those files to the adjacent `xe/` directory, and start `observe-digest.service` again. Keep the current database to retain subsequent reviews. The full deployment also installs the page.

## Temporary sensitive data review

For a time-limited inspection on XE, run the command below on the host after deployment. It starts a transient process for up to twelve hours. The service is never enabled on boot. Anyone signed into the named local desktop viewer on this machine can see the originals during that window. Use **End review** in the sidebar's Sensitive data page to end the window for all tabs.

```sh
systemd-run --user --collect --unit=observe-xe-review /usr/bin/python3 -B "$HOME/.local/share/agents-observe/xe/review.py"
```

The source reader uses independent in-memory cursors. It matches flagged events by session, agent, time, hook and native identity. The dashboard displays matching text instead of its stored substitute, including credentials if present. Pattern hits can be false positives. The review does not request hidden reasoning or render binary attachments. A value removed upstream or lacking a matching public record stays unavailable. The review process uses memory and a container-local Unix socket. The default archive, digest and exports retain the existing redaction policy. The review API requires a same-origin browser session for the desktop viewer of the default tenant.

### Finding classification and decisions

The local worker analyzes flagged fields during replay. The event archive and ingestion rules are unchanged. **High priority** includes provider-specific credential shapes, JWTs, strong credential assignments and unresolved credential formats. **Needs review** includes personal information and ambiguous matches. **Precaution** covers protected data without a more specific signal. **Likely benign** covers heuristics such as known utility switches, token counters, empty shell assignments, literal redaction markers, no-reply addresses and example patterns. None of these categories validates a credential. Keep ambiguous cases open until inspected.

The worker compares exact candidate text across sessions using a local keyed fingerprint. A list response exposes only temporary group IDs and metadata. Missing values stay separate by event or tool call. Utility rules can share a summary. Each event can contribute up to 64 distinct candidates plus an overflow signal. Inspecting a single original can highlight up to 100 occurrences per field. The heat map counts distinct events for the selected filters over 24 equal time intervals. Click a priority card to narrow it.

Only an explicit status change writes the private mode-0600 file `/data/tenants/default/review-decisions.json`. It holds the local grouping key and decisions by keyed identity and latest event ID. Keep this file private and back it up separately from SQLite if decisions must survive a volume replacement. Group IDs in the UI change on restart. Open clears the saved decision. A new event with a higher ID reopens a previously handled group. Decisions do not alter archived events or external accounts.

**Exposure** compares a matched literal against strings in that event's saved payload. An absent value may still appear in other records, sources or external systems. Missing originals give unknown storage evidence. Ollama input and output evidence requires a corresponding flagged field and recorded HTTP response. While review is active, the Logs JSON download button reports the IDs of flagged events in the requested archive. This notice resides in memory and identifies an attempted download of stored records. It cannot establish that the file was saved, that the original value was included, or that it left the machine. External transmissions, clipboard copies and other export paths are unverified.

The local viewer restriction applies to the list, detail, decision and download notification routes. Test with the disposable container below. It exercises cross-site denial, status updates, offsets, download reporting and archive integrity without writing decisions to a real review.

## Session explorer checks

Open [the explorer](http://127.0.0.1:4990/) in the signed-in browser. Search for an agent, toggle between views and compare **Window events** with the **All matches** row of the heat map. Select an interval to see which sessions contributed. The rolling activity query refreshes every 30 seconds while the explorer is open. The recent session list also responds to live updates, so the two snapshots can differ briefly.

The read-only, tenant-scoped `GET /api/insights/activity?window_s=86400` accepts 1,800 through 7,776,000 whole seconds. It returns the start and step in milliseconds, bin count, session limit and sparse counts by session and zero-based bin. The time range includes its start and excludes its end. A successful response omits empty bins. A failed request shows an unavailable or stale message. Verify an interval against the same timestamp boundaries and the most recent 1,000 sessions. The endpoint returns no prompt, response, payload or original review value.

During an active local review the search box matches flag metadata, including reasons, fields, session and event IDs. Sort by priority, count, time or field count. The occurrence strip jumps to the earliest matching event in an interval across pages. Keep originals and session text out of screenshots and logs. A restart clears in-memory originals. Native readers can reconstruct available records during the remaining review window. A live-only value without a replayable source will remain unavailable.

## Verification

Run the following from the repository root. The disposable test must have an empty data directory. Never pipe facts to a terminal or put raw session data in a test log.

```sh
python3 -B -m unittest discover -s collectors/xe
podman run --rm --network none --tmpfs /data:mode=1777 \
  -v "$PWD/app/server/test-xe.mjs:/app/server/test-xe.mjs:ro" \
  "localhost/observe-ai:$tag" node --import tsx test-xe.mjs
```

The import and repair use the same validation and masking functions as live intake. The repair runs in a transaction after a second verified online backup. It preserves event IDs and signatures. Check the live health endpoint, the three sidebar pages, provider timestamps and a session's usage breakdown after every rollout.
