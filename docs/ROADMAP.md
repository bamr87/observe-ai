# Roadmap

What is planned, most useful first. Nothing here is built.

| Step | What | Why |
| --- | --- | --- |
| 1 | Publish: repository, image, plugin, first run beside an existing Agents Observe | Nothing is released yet |
| 2 | Single sign-on (OpenID Connect), users and invitations | Tokens by hand do not suit larger teams, and an audit log should name people |
| 3 | OpenTelemetry in through the server, with a tenant's own token | A tenant already reads only its own metrics, logs and traces. On the way in the sender's word is still taken for the tenant; then it would be proven |
| 4 | Load test with many tenants, and a worker thread for each busy one | One large tenant is measured; many at once are not. Tenants share one thread, so a busy one slows the rest |
| 5 | Evaluation: score sessions with rules and local models, compare models and harnesses | The record is there; the judgement on it is not |
| 6 | PostgreSQL storage adapter and more than one server process | One process per data directory is the ceiling now |
| 7 | More sources: Kilo, Grok and Cursor sessions, GitHub Actions runs | Claude Code, Codex and Hermes are covered; Grok Bot in part |
| 8 | Alerts to email, chat and webhooks | Rules exist, and machines report alerts, but nobody is told unless they look |
