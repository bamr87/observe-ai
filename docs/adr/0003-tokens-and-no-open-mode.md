# 0003: A credential on every request, with no way to turn it off

Status: accepted, 2026-12-29

## Context

Upstream relies on listening on loopback. Any program on the machine, and until v0.9.12 any web page, could read everything agents had seen. A setting that turns sign-in off is the one that ends up in production.

## Decision

- Every route is refused unless a rule names the permission it needs. The rules are one list, in `platform/permissions.ts`.
- Credentials are tokens with one role, for one tenant or for the platform. Only their hashes are stored.
- A local install makes its own pair of tokens, readable by their owner alone. The hooks use the send-only one. `open` trades the other for a link that works once, for two minutes.
- The browser holds a cookie, never the token. An operator's requests name their tenant each time, so two tabs cannot cross.
- Passwords, invitations and single sign-on are left out for now.

## Consequences

- One person on one machine never sees a sign-in page, and is still protected.
- Teams hand out tokens by hand. That is tolerable for tens of people. Single sign-on is the next step in the [roadmap](../ROADMAP.md).
- A test fails when a route exists without a rule.
