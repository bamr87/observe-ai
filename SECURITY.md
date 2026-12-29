# Security

Report a vulnerability privately, through the repository's **Security → Report a vulnerability** page. Please do not open a public issue for it.

## What protects the data

| Threat | What stands in the way |
| --- | --- |
| Someone without a token | Every route needs a credential, except health, signing in and the page itself. There is no switch to turn this off. |
| One tenant reading another | Each tenant has a database file of its own, and a request holds a handle to one of them. Nothing filters rows by tenant, so no query can forget to. |
| A stolen machine token | Machines hold a send-only token. It cannot read anything, and an admin can revoke it. |
| Another program on the server's port | Before a hook sends anything to a local address, whoever listens there has to prove that it knows the token. Elsewhere TLS does this. |
| A server that is not honest | It can ask a hook for the title and branch of the session's own transcript, and of no other file. |
| A stolen token file or backup | Only hashes of tokens are stored. Files are readable by their owner alone. |
| A web page in the same browser | The server answers only to its own host names, checks the origin of signed-in requests, and takes JSON alone. |
| A secret in a prompt or in command output | Recognised formats and telling field names are masked before the event is stored, broadcast or logged. |
| One tenant using everything | Events, bytes and changes per minute, storage, open streams, request size and the length of every page and name are limited. |
| A deleted tenant coming back | Its files are moved aside in the same step. A tenant made later with the same id gets a new database and does not see the old audit log. |
| Someone without a token using everything | Nothing that they send is kept in memory, and sign-in takes 4 KB. |
| A database file from a stranger | An import copies rows. Triggers and views in the file stay behind. |

## What does not

- **Masking knows formats, not secrets.** A password written in a sentence looks like any other word. A tenant that must keep no text should choose **Names and counts only**.
- **Tenants share one process.** The limits keep each request short, so a busy tenant slows the others and does not stop them. A single 10 MB event can hold everyone up for most of a second. For a tenant that must not feel the others, run a separate server.
- **Some limits are your proxy's.** The server takes 2048 connections and does not count them by address.
- **An operator sees everything.** So does anyone who can read the data directory. Files are not encrypted by this software; use an encrypted disk.
- **The stores in `stack/` are for operators.** Grafana, Kibana and Phoenix show every tenant to whoever signs in. The collector sorts telemetry by the `tenant.id` that the sender gives and does not check it. Do not hand these pages or `OTLP_TOKEN` to tenants.
- **On your own machine, other programs you run can read your token**, as they can read your other files.
- **Cookies ignore ports.** Another service on `localhost` can receive the dashboard's cookie. Give a shared server a host name of its own.
