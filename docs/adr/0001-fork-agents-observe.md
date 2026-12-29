# 0001: Fork Agents Observe, with a new name and no compatibility layer

Status: accepted, 2026-12-29

## Context

Agents Observe has the dashboard we want: live, searchable, and aware of what each agent's events mean. It is built for one person. It has no sign-in, one database, no retention and no masking, and its plugin and API assume all of that. Tenants change every route, the storage layer, the hooks and the client's own state.

## Decision

Fork it at `b3a7238`, keep the history and the license, and rename everything: product, environment variables, data directory, container and port. Do not read the old names. Offer an import command instead.

## Consequences

- Both products run on one machine without touching each other, so nobody has to switch on a given day.
- Upstream changes come over one at a time, by cherry-pick and `scripts/rebrand.sh`. The further we go, the more each one costs.
- We answer for the whole of it: dependencies, the plugin and new hook events.

An adapter that reads a running Agents Observe was the other option. It would have kept the stream of upstream fixes. It could not have separated tenants or masked anything, because the data would already have been stored without either.
