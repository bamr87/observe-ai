# Contributing

1. Read [AGENTS.md](AGENTS.md). Its rules are for people too.
2. `just install`, then `just dev`.
3. Make the change on a branch, with a test that fails without it.
4. `just check`. If you touched `stack/`, `collectors/` or the `Dockerfile`, also `just smoke`.
5. Open a pull request that says what changes for a user.

In a bug report, say what you did, what you expected, what happened, and your operating system, Node.js and Claude Code versions. Event payloads can hold private text: check what you paste. Report vulnerabilities as [SECURITY.md](SECURITY.md) describes.
