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
- The Grok Build history reader adds prompts for sessions outside the Agent Host feed. Ollama access logs supply endpoint, duration and HTTP status from the last ten minutes at first start and from the cursor thereafter. They contain no request bodies or token counts. The model-plane and harness readers import recorded evaluation runs from the local fleet checkout. GitHub Actions polls the latest 50 runs in each of the hub and Observe AI repositories every five minutes. Its working directory is the local checkout used for the query. The remote runner directory is unknown.
- A transcript reference may identify a JSONL file, native database, benchmark record, cloud conversation URI, run URL or container log. Check session metadata for the working directory source. Tool path inference is labeled. The importer leaves missing evidence empty. Work context groups sessions by canonical project. Only explicit native parent references populate the separate parent column.
- For model requests input includes cache reads. Output is separate. Use the Codex request inspector to see visible prompts, tools and reported cache counts. Repeated context can contribute input on many requests. Provider counters cannot identify the precise token count of each visible snippet. Do not add the legacy usage stream to request records. Missing cache and price data stay unknown. Transcript estimates use the API list price when available. XE leaves transcript parsing off.
- The digest reads the default review tenant's SQLite file in read-only mode and uses its own processed-ID database. It requires the dashboard session cookie for the page and summaries. Only masked event excerpts reach the local model. Machine reports and inference telemetry do not recursively generate review work.

## Temporary sensitive data review

For a time-limited inspection on XE, run the command below on the host after deployment. It starts a transient process for up to twelve hours. The service is never enabled on boot. Anyone signed into the named local desktop viewer on this machine can see the originals during that window. Use **End review** in the sidebar's Sensitive data page to end the window for all tabs.

```sh
systemd-run --user --collect --unit=observe-xe-review /usr/bin/python3 -B "$HOME/.local/share/agents-observe/xe/review.py"
```

The source reader uses independent in-memory cursors. It matches flagged events by session, agent, time, hook and native identity. The dashboard displays matching text instead of its stored substitute, including credentials if present. Pattern hits can be false positives. The review does not request hidden reasoning or render binary attachments. A value removed upstream or lacking a matching public record stays unavailable. The review process uses memory and a container-local Unix socket. The default archive, digest and exports retain the existing redaction policy. The review API requires a same-origin browser session for the desktop viewer of the default tenant.

## Verification

Run the following from the repository root. The disposable test must have an empty data directory. Never pipe facts to a terminal or put raw session data in a test log.

```sh
python3 -B -m unittest discover -s collectors/xe
podman run --rm --network none --tmpfs /data:mode=1777 \
  -v "$PWD/app/server/test-xe.mjs:/app/server/test-xe.mjs:ro" \
  "localhost/observe-ai:$tag" node --import tsx test-xe.mjs
```

The import and repair use the same validation and masking functions as live intake. The repair runs in a transaction after a second verified online backup. It preserves event IDs and signatures. Check the live health endpoint, the three sidebar pages, provider timestamps and a session's usage breakdown after every rollout.
