# 0006: Machines report, and decide what may be asked of them

Status: accepted, 2026-12-29

## Context

People want to see and manage the jobs of a server from the dashboard. The usual ways are an agent that listens on the machine, or a server that holds SSH keys or a container socket. Either one turns a break-in at the dashboard into a break-in on every machine.

## Decision

- The machine calls the server. One request sends its state and brings back what somebody asked for. The machine opens no port, and the server holds no key to it.
- A file on the machine lists the jobs that may be started, stopped or restarted. The list is empty until its owner fills it. The server shows only what the machine offers, and the machine checks each request again.
- A request is one verb from a short list and the id of one job that the machine itself reported. There is no way to send a command.
- The reporter runs as the login user. System units can be seen and not touched.
- A token with the role `machine` speaks for one machine and reads nothing.

## Consequences

- Somebody who takes over the server can do what the lists allow, such as restarting a shop, and no more.
- Managing something new means editing a file on that machine. This is slower than a switch in the dashboard, on purpose.
- A request takes up to 5 seconds to arrive, and the answer "noted" is not "done". The page shows the difference.
- A fix that needs root, such as restarting a system service, still needs a login on the machine.
