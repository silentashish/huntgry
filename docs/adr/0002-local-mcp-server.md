# ADR-0002: A local MCP server for Claude, as a second caller of the remote gateway

Status: **Accepted** · Date: 2026-12-14 · Issue: #193 · Related: [ADR-0001](0001-mobile-remote-control-relay.md)

## Context

The owner wants to use Huntgry from Claude Code: read the board, the queue, runs and results
waiting for review, add a posting, queue tailoring and answer a run. Claude reaches other software
through MCP servers. ADR-0001 built one way into Huntgry's services from outside the window, the
remote gateway, with a closed command list, the desktop validators, rate limits and a write-ahead
audit log. ADR-0001 also kept the Mac outbound-only: nothing listened. MCP from Claude Code needs
something Claude can call, which means either a process Claude starts (stdio) or an endpoint (HTTP).

## Decision drivers

- One writer for the workspace: nothing may race the open app on the queue, the runs or the jobs.
- No new back door: the same validators, rate limits and audit log as the phone.
- Human decisions (approve, discard, reject, starting an unattended pipeline) stay human.
- Off by default; reachable from this Mac only; a revocable credential.

## Considered options

1. **A stdio MCP server in its own process that reads the workspace.** Rejected: a second writer
   with its own copy of the rules (or without them), outside the audit log.
2. **A stdio shim that Claude starts and that forwards to the app.** Possible later for Claude
   Desktop (`.mcpb`). It still needs an endpoint in the app, so it is a client of option 3, not
   an alternative to it.
3. **Streamable HTTP served by the running app on loopback, calling the gateway.** Chosen.

## Decision

The app serves MCP over Streamable HTTP at `http://127.0.0.1:39193/mcp`, only while Settings →
Claude (MCP) is on. Each tool calls `Gateway.local(MCP_CALLER, name, args)`. That method allows
`LOCAL_COMMANDS` only (reads, `jobs.addUrl`, `queue.enqueue`, `queue.setPaused`, `run.reply`),
runs the package guard and the dispatch the phone uses, rate-limits per caller, and audits writes
and refusals as **Claude (MCP)**. Requests need a bearer token (`safeStorage`, regenerable), a
loopback `Host`, and no browser `Origin`. The server is stateless: one `McpServer` per POST.

The owner's added scope (2026-12-14) adds the Board: Claude reads each job's Board status and
moves a card through `Gateway.localMove`, which asks the Board's own `moveFor` and runs the
Board's own write (`applications:update-tracking` / `jobs:update`, now shared functions), audited
as **Claude (MCP)**. `huntgry_open_job` focuses the window and sends one event that can only open a
saved job's drawer or an application's Board card; it is not navigation. Only the app's shell
window (never a hidden helper window) is focused and sent the request, and it answers what it did
(opened, pending behind an unsaved-changes prompt, busy with one), so Claude never reports an open
that did not happen. A Board move is planned again after its write-ahead entry and refused if the
card changed meanwhile.

This narrows ADR-0001's "nothing listens on the Mac" to the relay path. The MCP listener is a
separate, opt-in exception on the loopback interface.

## Security model

See [docs/changes/193-mcp-server.md](../changes/193-mcp-server.md#security-model). In short: the
loopback bind, the Host and Origin guards (DNS rebinding, web pages), the constant-time token
compared on every request, a 256 KiB body cap, the shared rate limits and audit log, and no
review decision or pipeline start reachable.

## Consequences

- A local process that can read the user's Claude config (where Claude Code stores the header)
  can call Huntgry. That is the same trust boundary as Claude Code itself; **Regenerate token**
  revokes it. The button passes the token to `claude` on stdin, never as an argument; the copy
  fallback can leave it on the clipboard and in shell history (documented).
- Claude Code cannot tell which program answers on the loopback port. Turning the server off
  revokes the token, so a program holding the port then only receives a dead token. While the
  app is not running, or the port is taken by another program, the registered token is still
  live: that window is documented, and **Regenerate token** closes it.
- A fixed port can be taken by another program; the card says so and the port can be changed in
  `settings.json`.
- Shutdown refuses local writes at their commit boundary, drains admitted calls (up to 30 s), and
  then waits, without a deadline, for writes past their write-ahead entry to record their outcome,
  before the queue and runs stop. A service that never returns would hold quit; that is preferred
  to stopping the queue under a half-recorded write.
- Add to Claude Code replaces only registrations Huntgry recorded adding (per Claude account), and
  needs a Claude Code that reads `mcp add-json` from stdin; otherwise the owner uses Copy command.
- New MCP tools need a `LOCAL_COMMANDS` entry and a test change. That is deliberate.
