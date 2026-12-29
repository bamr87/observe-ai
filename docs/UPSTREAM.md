# Upstream

Observe AI forked [simple10/agents-observe](https://github.com/simple10/agents-observe) at `b3a7238`, four commits after v0.9.12. The full history is here, so `git log` and `git blame` reach back past the fork.

## Bring a change over

```bash
git remote add upstream https://github.com/simple10/agents-observe.git
git remote set-url --push upstream DISABLED
git fetch upstream
git cherry-pick -x <commit>          # keeps the author, and records the source
scripts/rebrand.sh <changed files>   # upstream's names to ours
```

Look at a change to storage or routes with tenants in mind. Upstream has one database and no sign-in: a new route needs a rule in `app/server/src/platform/permissions.ts`, and is refused until it has one.

## Taken since the fork

| Upstream | What |
| --- | --- |
| [Pull request 30](https://github.com/simple10/agents-observe/pull/30), Paul-Louis NECH | Codex cached input was counted twice |

## Worth offering back

Fixes that do not depend on tenants: reading a session changed its stop time, a tool batch stored its calls' output twice, and an upgrade removed the working container before it had the new image.
