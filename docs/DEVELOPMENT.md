# Development

[AGENTS.md](../AGENTS.md) has the commands and the rules. This page has the background.

## The path of an event

1. Claude Code runs `hooks/scripts/hook.sh` with the event on standard input. The script starts `observe_cli.mjs` in the background and returns, so the agent never waits.
2. `observe_cli.mjs` passes the event to `lib/agents/<class>.mjs`, which wraps it in an envelope: whose session, which project, and flags such as `stopsSession`. It sends that to `POST /api/events` with an ingest token.
3. `platform/gate.ts` checks the host name, the credential, the permission and the limits, and opens the tenant's store.
4. `routes/events.ts` hashes the event for duplicates, applies the tenant's content mode, stores it, applies the flags and sends it to open dashboards of that tenant.
5. The dashboard derives everything else, such as an agent's status or which rows belong together, from the stream. Storing an event does not look at what a tool call means; only `insights/` does, when someone asks it.

When the server lacks something that only the client machine has, such as a session's readable name, its answer asks for it. `lib/callbacks.mjs` fetches it and sends it back, to the same server's callback route and nowhere else.

## Layout of the server

| Path | What is there |
| --- | --- |
| `platform/platform.ts` | Ties the rest together: first start, sign-in codes, limits |
| `platform/control-db.ts` | Tenants, tokens, browser sessions, audit log |
| `platform/tenant-stores.ts` | Opens, leases and closes one database per tenant |
| `platform/gate.ts`, `permissions.ts`, `origin.ts` | What every request passes through |
| `platform/redact.ts`, `retention.ts`, `import.ts`, `metrics.ts` | Masking, expiry, import, counters |
| `storage/` | The SQL, close to upstream's |
| `routes/`, `websocket.ts` | The API and the live stream |
| `insights/` | What sessions did, cost and wait for: `/api/insights/*`. It reads events a page at a time, lets other requests in between and keeps short strings only, because all tenants share the process |
| `machines/` | What machines report and what is asked of them: `/api/machines/*` |
| `cli.ts` | The admin command line, which works on the data directory itself |

The other end of `machines/` is the Python program in [`machines/`](../machines/README.md) at the root. A change to the report changes `app/server/src/machines/report.ts` and `machines/twindash/report.py` together.

Tests sit beside the code. `test-context.ts` gives one a real server with tenants and tokens.

## Working on more than one branch

Each worktree needs ports and data of its own. Put them in its `.env`, which `just` reads and git ignores:

```bash
OBSERVE_AI_SERVER_PORT=4971
OBSERVE_AI_DEV_CLIENT_PORT=5179
OBSERVE_AI_LOCAL_DATA_ROOT=./data
```

## Timeline rendering

The activity timeline (`app/client/src/components/timeline/`) is the most performance-sensitive part of the client. On large sessions (5k+ historical events) it's trivially easy to regress live-mode CPU from ~10% to 100%+ with a small, innocent-looking change. **Profile CPU (DevTools Performance → record ~5s in live mode) on a busy session before committing any change to `activity-timeline.tsx`, `agent-lane.tsx`, `agent-label.tsx`, or anything they import.**

The two files have big banner comments at the top listing the specific gotchas; this section gives the why.

### Why it's fragile

`DotContainer` uses the Web Animations API to translate hundreds of event dots continuously. When everything is set up correctly the animation runs entirely on the compositor thread (GPU) and costs near-zero CPU. When something trips up layer promotion, the browser silently falls back to repainting the layer on the main thread every frame — that's the 100%+ CPU regression.

### Common traps

- **Opacity anywhere near the animating container.** Any `opacity < 1` (or `filter`, `backdrop-filter`, etc.) on a sibling or ancestor of `DotContainer` can cause the browser to merge their compositor layers. The AgentLane row uses absolute-positioned siblings (not a flex row) specifically so the name button's opacity stays isolated from the dots wrapper. Don't put both in the same flex cell.

- **Siblings inside the dots wrapper.** Tick marks live in their own absolute-positioned wrapper so `DotContainer` is the only child of its parent. Adding anything else to the dots wrapper forces the compositor to synchronize multiple layers per frame.

- **`visibility: hidden` instead of `display: none` on animated elements.** `visibility: hidden` keeps the CSS animation timeline running and any `will-change` layer allocated. Use `display: none` for anything that should truly go dormant between uses (see the Live/Rewind transition spinner).

- **Memoizing a slice that depends on `Date.now()`.** The `visibleEvents` computation in AgentLane is intentionally NOT memoized because its cutoff depends on wall-clock time. Memoizing it on `[events, rangeMs]` creates a classic stale-state bug: events age out of view but the slice stays non-empty, so `DotContainer` stays mounted and its Web Animation loops forever with nothing visible on screen.

- **Per-dot Radix Tooltips.** One shared Tooltip per lane with a moving anchor span is cheaper than N Tooltip context providers. The dot hover state is tracked in plain React state.

- **Missing React.memo on dot/agent rendering.** `useEffectiveEvents` returns a new array every WS flush and `useAgents` rebuilds Agent objects every flush, even when nothing in a lane has changed. `DotContainer` (length + trailing event id) and `AgentLabel` (agent field comparison) both need content-aware `React.memo` to skip unnecessary re-renders.

### When profiling

Look at the Performance flame graph:

- **"Composite Layers" dominant** → GPU path is working. CPU should be single digits.
- **"Paint" or "Layout" repeating every frame** → the compositor fell back to CPU rasterization. Something broke layer promotion.
- **`setAnchorTime` firing more than once per `rangeMs`** → the animation re-start loop is running too hot.
- **Live mode CPU similar with and without dots visible** → good sign; the animation alone shouldn't cost much.

## Release

1. On a branch, run `scripts/release.sh <version>` after adding the version to `CHANGELOG.md`. It sets the version everywhere, then runs every check, the image build and the smoke test.
2. Merge the pull request.
3. Tag the merge commit `v<version>` and push the tag. The release workflow builds the image for amd64 and arm64 and creates the release. A version with a hyphen, such as `1.0.0-alpha.1`, becomes a pre-release and leaves `latest` alone.

`scripts/test-fresh-install.sh` installs the plugin in a clean container with the real Claude Code. It needs an OAuth token: see [its README](../test/fresh-install/README.md).
