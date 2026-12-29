# Moving from Agents Observe

The two run side by side. Observe AI uses its own port (4990), container, data directory and settings, and never touches the other's.

## Try it with your history

```bash
node hooks/scripts/observe_cli.mjs start
node hooks/scripts/observe_cli.mjs admin import ~/.agents-observe/data/observe.db --tenant default
node hooks/scripts/observe_cli.mjs open
```

The import reads the old database and does not change it. Credentials it recognises are masked on the way in. Stop the old server first if you want its very last events. A plugin install of Agents Observe keeps its database under `~/.claude/plugins/data/` instead.

## Move the hooks

With both plugins installed, every event goes to both. When you are ready, remove the old one: `claude plugin uninstall agents-observe`.

## What changed

| Agents Observe | Observe AI |
| --- | --- |
| `AGENTS_OBSERVE_*` | `OBSERVE_AI_*`. The old names are not read |
| Port 4981 | Port 4990 |
| `~/.agents-observe` | `~/.observe-ai` |
| One `observe.db` | `control.db`, and `tenants/<id>/observe.db` for each tenant |
| `AGENTS_OBSERVE_DB_PATH` | `OBSERVE_AI_DATA_DIR`, a directory |
| No sign-in | A token on every request. `open` signs you in |
| Events kept for ever, as sent | Kept for 90 days with credentials masked. Both can be changed under **Settings → Access** |

A program that calls the API needs a token: `viewer` to read, `ingest` to send. The routes are the same, and so are the answers, with one exception. `GET /api/sessions/:id/events` gives at most 2,000 events. While there may be more, the answer has an `X-Next-Cursor` header: ask again with its value as `?cursor=`, until the header is gone. A page can be short, or empty, and still not be the last. `?offset=` is refused.

Ids, hook names and names of agent classes are limited to 200 characters and one line, and a filter to 20 patterns.
