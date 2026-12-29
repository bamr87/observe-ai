# 0005: Mask credentials before storing, and offer a mode without text

Status: accepted, 2026-12-29

## Context

Hook payloads hold whatever the agent saw: files, environment dumps, command output. Upstream stores them as they come. Masking when data is shown leaves the secret on the disk and in every backup.

## Decision

An event is masked before it is stored, broadcast or logged. Each tenant has a mode:

- `redacted`, the default, keeps text and masks known credential formats, values under telling names, passwords in addresses and authorization headers.
- `metadata` keeps names, times, sizes and counts, and no text.
- `full` keeps everything.

Duplicates are recognised by a hash taken before masking, so masking cannot make two different events look the same.

## Consequences

- The default keeps what makes the dashboard useful. A stricter default, `metadata`, was considered: it hides prompts, commands and results, which are what people open the dashboard to see. An organization that needs it sets it per tenant.
- Unknown formats get through. [SECURITY.md](../../SECURITY.md) says so plainly.
- A change of mode applies to new events. Old ones stay as they were stored.
