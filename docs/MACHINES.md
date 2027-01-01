# Machines

The Machines page shows the servers and workstations that report to a tenant: load, memory, GPUs and disks, open alerts, checks that are not fine, and every job, which means services, timers and containers. Where a machine allows it, people start, stop and restart its jobs from here.

A small program on the machine, [`twindash`](../machines/README.md), collects all of this and sends it. It needs Linux with systemd and Python 3.11, and no root.

## Add a machine

1. Create a token with the role `machine`, in Settings under Access or on the command line. A token belongs to the first machine that uses it: a second machine needs a second token.

   ```bash
   oai token create --tenant acme --role machine --name "web-1"
   ```

2. On the machine, save the token in `~/.config/twindash/observe-ai.token` and make it yours alone with `chmod 600`.
3. Copy `machines/machines/example.toml` to `web-1.toml`, describe the machine in it, and add the address of this server:

   ```toml
   [observe]
   url = "https://observe.example.com"
   ```

4. Start it: `twindash deploy web-1` from your own computer, then `twindash report install` on the machine. `twindash report status` says whether the token works.

The machine appears within a minute. It counts as away after three missed reports, and at least 90 seconds. An admin can then make the page forget it.

## Who may do what

| Role | On the Machines page |
| --- | --- |
| `viewer` | Sees everything |
| `member` | Also acknowledges alerts, mutes a pattern for 30 days and has it judged again |
| `admin` | Also starts, stops and restarts jobs, and forgets a machine |
| `machine` | Sends reports for one machine. It reads nothing |

The machine has the last word. Its own file lists which jobs may be started, stopped or restarted, and whether alerts may be changed. **Until that file lists something, nothing can be asked of the machine.** System units cannot be listed, because twindash runs without root.

```toml
[observe.allow]
restart = ["user:shop.service", "container:shop-*"]
start = ["user:nightly-*.service"]
alerts = true
```

A job's id is `user:<unit>`, `system:<unit>` or `container:<name>`. Rest the pointer on a job's name to see it.

## What happens to a request

The server never connects to a machine. A request waits until the machine's next report, which is at most 5 seconds away while somebody looks at the page, and goes out in the answer. The machine checks it against its own file, runs `systemctl --user` or the container runtime, and says what happened. The page shows each step under **Asked from here**, and the audit log keeps who asked.

A request that the machine does not fetch within 5 minutes expires. One that it fetched and never answered shows as "no answer": the job may or may not have changed.

## What is kept

The latest report of each machine, its alerts and the requests are in the tenant's own database, and leave with it. Alerts and requests follow the tenant's retention. The server keeps no history of load or memory: use the `node` part of the stack, or twindash's own Prometheus and Grafana, for charts.

Alert texts hold lines of the machine's journal. twindash masks common credential formats and the server masks what it knows before it stores them, but a journal can hold anything. Set `alerts = false` under `[observe]` to send none.

## The API

| Request | Role | What it does |
| --- | --- | --- |
| `GET /api/machines` | `viewer` | Every machine, with resources and counts |
| `GET /api/machines/<name>` | `viewer` | One machine, with checks, jobs and requests |
| `GET /api/machines/<name>/alerts` | `viewer` | Its alerts. `state=open` or `all`, `severity`, `before`, `limit` up to 500 |
| `POST /api/machines/<name>/jobs/<verb>` | `admin` | `start`, `stop` or `restart`; the body is `{"job": "<id>"}` |
| `POST /api/machines/<name>/alerts/ack` | `member` | The body is `{"ids": [1, 2]}` |
| `POST /api/machines/<name>/patterns/<fingerprint>/<verb>` | `member` | `mute` (`{"days": 30, "reason": "…"}`), `unmute` or `judge` |
| `DELETE /api/machines/<name>` | `admin` | Forgets the machine |
| `POST /api/machines/report` | `machine` | What the machine sends |

The answer to a job request is `202`: it was noted, not yet done. Read the machine again to see what became of it.
