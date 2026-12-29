# 0002: One SQLite file per tenant

Status: accepted, 2026-12-29

## Context

Upstream's storage is some fifty SQL statements over one SQLite file. Tenants can be separated by a `tenant_id` column that every statement filters on, by a schema or row policies in PostgreSQL, or by a file each.

## Decision

Each tenant has `<data>/tenants/<id>/observe.db`. `<data>/control.db` holds tenants, tokens, browser sessions and the audit log. A request is given a handle to one tenant's file after it has been authenticated, and has no way to name another.

## Consequences

- No query can leak across tenants by leaving out a filter. The storage code stayed close to upstream's.
- Deleting, exporting, limiting and measuring a tenant are operations on a file.
- One tenant's heavy write does not lock another's.
- A question across all tenants means opening each file. Only operators ask one, and only for sizes.
- One server process per data directory. More than one machine needs another storage adapter, which is on the [roadmap](../ROADMAP.md).
- The server caches open files. It compares the file's identity each time, because the command line can delete and recreate a tenant while the server runs.
