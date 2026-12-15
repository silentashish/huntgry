# #193 — Claude (MCP): a local MCP server so Claude can call Huntgry

Issue: [silentashish/huntgry#193](https://github.com/silentashish/huntgry/issues/193) · Builds on
[ADR-0001](../adr/0001-mobile-remote-control-relay.md) (the remote gateway) · Decision record:
[ADR-0002](../adr/0002-local-mcp-server.md)

## Context & problem

The owner works in Claude Code most of the day and wants to ask "what's on my board?", "add this
posting", "tailor my resume for job X" or "what's waiting for review?" there, without switching to
the app. Claude reaches other software through MCP (Model Context Protocol) servers. Huntgry had no
such entry point. The phone already reaches the same features through the remote gateway
(`src/main/remote/gateway.ts`), and that gateway applies the validators, rate limits and audit log
those features need. The MCP server had to be a second caller of that gateway, not a new back door
with business logic of its own.

## What changed and why

| Area | Files | Why |
| --- | --- | --- |
| Gateway: local callers | `src/main/remote/gateway.ts`, `audit.ts`, `state.ts` | `Gateway.local(caller, name, args)` runs one command for a caller on this Mac. It runs the package guard (`requireCommand`), a closed allow-list (`LOCAL_COMMANDS`), the per-caller rate limits a phone gets, the same `dispatch` (`requireRunId`, `requireItemId`, `requireEnqueueInput`, `assertPublicUrl`, `MAX_TEXT`), and the audit log's write-ahead and outcome entries for writes. The caller is written as `deviceId: "claude-mcp"`, `sid: "local"`, with no `seq` (a local caller has no envelope counter, so `AuditStart.seq` became optional). Settings → Remote control → Audit log names it **Claude (MCP)**, and the column header changed from "Phone" to "From". A validator's own message ("Invalid job id.") is returned through `safeText`, as `desktopCall` already does, and not hidden behind the generic phone message. `localJobs` and `localJob` serve job lookups as rate-limited reads under the same audit policy (an unknown id or a rate-limited read is an audited refusal). `jobs.addUrl` from a local caller is admitted one fetch at a time and at most 6 a minute, because the desktop's posting loader is serial. If the outcome entry cannot be written after a command ran, Claude is told the command ran and to check the app before retrying (a failed write-ahead entry still means "not run"). `run.reply` tells a local caller whether the answer was delivered or held for a free queue slot. Local entries (no `seq`) stay in the JSONL but out of the bounded phone redelivery index, so they never evict a phone's stored result. |
| MCP tools | `src/main/mcp/tools.ts` | 13 tools, each a thin mapping onto one allow-listed command. Each tool returns compact text plus `structuredContent` (the phone's projections, never a path or `params`). Annotations: reads are `readOnlyHint`, `idempotentHint`, not open-world. `huntgry_add_job_by_url`, `huntgry_tailor_job` and `huntgry_reply_to_run` are open-world (they fetch the web or run an agent). Pause and resume are idempotent; add by URL is not (each call fetches the posting again and merges fresh data). None is destructive. `huntgry_reply_to_run` says "Reply queued" when the queue holds the answer for a free slot. Errors come back as tool results with `isError: true` and the message the app shows. |
| MCP HTTP server | `src/main/mcp/http.ts` | Streamable HTTP via `@modelcontextprotocol/sdk`, stateless (a new `McpServer` and transport for each POST, JSON answers, no sessions or SSE), bound to `127.0.0.1` at `/mcp`. Checks run in this order: path, loopback `Host`, no `Origin` and no `Sec-Fetch-Site`, bearer token (constant-time comparison of SHA-256 digests, read on every request), POST only, body at most 256 KiB and valid JSON, then the token again once the whole body arrived (only then is a call admitted). At most 8 requests at once (503 beyond) over at most 32 sockets; refusals close their connection and are logged once per reason per 10 s. `close()` stops admitting and waits up to 30 s for admitted tool calls to settle through their audit outcome before it cuts the sockets. Electron-free, so tests start it on an ephemeral port. |
| Token, switch, Claude Code | `src/main/mcp/token.ts`, `settings.ts`, `claude.ts`, `ipc.ts` | The token is 32 random bytes (base64url), encrypted with `safeStorage` in `userData/mcp/token.json` (mode 0600), and replaced by **Regenerate token**. `settings.json` gains `mcp: { enabled, port }`: off by default, port 39193. **Add to Claude Code** first checks that the CLI reads `mcp add-json` from stdin (`claude mcp add-json --help`); on an older Claude Code it runs nothing and says to update or copy the command. It then looks the names up (`claude mcp get huntgry`, and `huntgry-pending`) and replaces an entry only when Huntgry recorded adding it, for this Claude account, with that URL (`userData/mcp/registrations.json`, `registrations.ts`); any other entry, even a loopback `/mcp` one, is left for the owner. It registers as `huntgry-pending` first, then replaces Huntgry's own `huntgry` and removes the pending entry, so a failed add never costs a working registration. Registration uses `claude mcp add-json --scope user <name> -` with the JSON (token included) on stdin, so the token is never in a process argument. Every call runs through `execFile` with no shell, uses the `claude` that `findClaude` finds, and runs on the account chosen in Settings → Agents. Output is scrubbed of the token. **Copy command** writes the documented `claude mcp add … --header …` form to the clipboard from main. **Turning the switch off revokes the token** (a new one is minted), so the registration Claude Code keeps stops working until it is added again. `settings.json` writes are serialized (`updateSettings`), and the switch's write and the listener change are one queued step. |
| Lifecycle | `src/main/index.ts`, `src/main/ipc.ts`, `src/main/remote/ipc.ts` | `startMcp()` after `startRemote()`. `remoteGateway()` hands the MCP layer the app's one `Gateway`, so the rate limits and the audit log are shared with the phone. On quit the listener closes first and drains admitted calls, before the pipeline, the queue and the runs stop. |
| Settings card | `src/renderer/src/pages/settings/ClaudeMcpCard.tsx`, `SectionNav.tsx`, `index.tsx`, `src/shared/mcp-types.ts`, `src/preload/mcp.ts` | A **Claude (MCP)** section with a status pill (Off / Listening / Not running), the switch, the URL, the command with the token masked, **Add to Claude Code**, **Copy command** and **Regenerate token** (with a confirm step). The token never crosses IPC. |
| Dependencies | `package.json`, both lockfiles | `@modelcontextprotocol/sdk` ^1.32.2 and `zod` ^4. |
| E2E fixture | `e2e/fixtures/fake-agent/agent.mjs`, `index.ts`, `e2e/pages/settings.ts` | The scripted `claude` keeps an MCP registry under the sandbox (`get`, `add`, `add-json` from stdin, `remove`, with the real CLI's wording and failures) and never touches a real config. |
| Settings writes | `src/main/workspace/settings.ts` | `updateSettings(file, fn)`: read, merge and write one at a time per file, each through its own temp file; `saveSettings` uses it. |

### Tools (v1)

| Tool | Command | Kind |
| --- | --- | --- |
| `huntgry_status` | `status.get` | read |
| `huntgry_list_jobs` (status: active · not-tailored · tailored · dismissed · all; boardStatus; query; limit ≤ 100), numbered, each with its Board status, applied date and match score | `localBoard` + filter | read |
| `huntgry_get_job` (description cut at 8,000 characters, marked as data; its Board line) | `localJob` + `localBoard` | read |
| `huntgry_list_applications`: the Board, column by column, numbered | `localBoard` + `buildBoard` | read |
| `huntgry_list_runs` (cursor) | `runs.list` | read |
| `huntgry_get_run` (sinceSeq; transcript page of 20, items cut) | `run.get` | read |
| `huntgry_queue` | `queue.get` | read |
| `huntgry_list_reviews` | `review.list` | read |
| `huntgry_get_review` | `review.get` | read |
| `huntgry_add_job_by_url` | `jobs.addUrl` | write |
| `huntgry_tailor_job` (jobIds, coverLetter, dateStyle, notes, agent) | `queue.enqueue` | write |
| `huntgry_queue_pause` / `huntgry_queue_resume` | `queue.setPaused` | write |
| `huntgry_reply_to_run` | `run.reply` | write |
| `huntgry_set_job_status` (jobId or applicationId; status: not-started · generated · applied · interviewing · offer · rejected · archived) | `localMove`: the Board's `moveFor`, then `updateApplicationTracking` / `updateSavedJob` | write (idempotent) |
| `huntgry_open_job` (jobId or applicationId) | `localOpen`: focus the shell window, `mcp:open-job`, the window's answer (opened · pending · busy · unconfirmed) | window only |

Lists (jobs, the Board, runs, the queue, reviews) are numbered, and every tool that acts on a
picked item (`huntgry_set_job_status`, `huntgry_open_job`, `huntgry_tailor_job`,
`huntgry_reply_to_run`) tells Claude to show the numbered list and confirm the pick before calling.

### Board status and selection (owner's added scope)

| Area | Files | Why |
| --- | --- | --- |
| Board view | `src/main/remote/board-view.ts` | The Board as Claude sees it, built with the Board's own `buildBoard` from what the Board page loads (saved jobs, applications, the queue, Automation's prepared forms, the profile's signals). Per job: `boardStatus` (the application's status, or `not-started` when it has none, so a dismissed saved job is `not-started` in the Archived column), the column and its label, the applied date, the match score (`jobMatch`, #149, the number the Jobs page shows; `≈` for a title-only estimate) and resume coverage after tailoring (#151). `planMove` maps a status to its column and asks the Board's own `moveFor`: a move the Board would not make is refused with the columns it can go to. |
| Gateway | `src/main/remote/gateway.ts` | `localBoard` and `localJobDetail` (a job and its Board line from one snapshot, one read) are local reads (rate-limited, refusals audited). `localOpen` has its own budget (one window change every 2 s; the same job again within 10 s answered, not repeated). `localMove` writes the `board.move` write-ahead and outcome entries (with `from` / `to` and the ids) as Claude (MCP), allows 20 moves a minute, writes nothing when the card is already in that column, runs moves of one card one at a time, plans the move again on the card as it is after the write-ahead fsync (a card that changed meanwhile is refused as `stale`, nothing written), and records the outcome from the committed write before reading the Board back (a failed read-back leaves a done move done). Saved job ids are checked with the desktop's `JOB_ID_PATTERN`, so every listed id can be passed back. `stopLocal` / `resumeLocal` gate local writes at their commit boundary for shutdown. |
| The Board's writes, shared | `src/main/applications/track.ts`, `src/main/jobs/update.ts` | The bodies of `applications:update-tracking` and `jobs:update` moved unchanged into Electron-free functions that the IPC handlers and the MCP path both call: the same checks, the same `huntgry.json` (status, `appliedAt` the first time it becomes applied, `statusChangedAt`, `archivedAt`) or job file. |
| Board service | `src/main/mcp/board-service.ts` | Loads the snapshot, runs those two writes, then emits `applications:changed` so an open Board reloads. `open` restores and focuses the window and sends `mcp:open-job`. |
| Open in the window | `src/main/shell-window.ts`, `src/main/mcp/open-window.ts`, `src/shared/mcp-types.ts`, `src/shared/events.ts`, `src/renderer/src/navigation.ts`, `AppLayout.tsx` | Only the shell window (registered when it is created; never a hidden helper window such as the posting loader) is restored, focused and sent the request. `mcp:open-job` carries only `{ page: 'jobs', jobId }` or `{ page: 'board', applicationId }` and a request id. `openJobDecision` maps those to Jobs → Saved with the drawer open or the Board with the card's drawer open, through the shell's leave guard, and the window answers (`mcp:open-job-ack`, accepted only from the shell window): `opened`, `pending` (unsaved work: the owner is asked first), or `busy` (a prompt is already showing and is not replaced). No answer within 3 s is `unconfirmed`. Anything else in the event is ignored. |
| Board list rows | `src/main/mcp/tools.ts` | Only cards the job tools can pick (a saved job or an application) are numbered; a queue item whose saved job is gone is listed with its queue item and run, unnumbered. `huntgry_set_job_status` advertises the allowed statuses but passes any string to the handler, so an unknown one gets the app's message and an audited refusal. |

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant CC as Claude Code
    participant H as MCP HTTP server<br/>(127.0.0.1:39193/mcp)
    participant T as tools.ts
    participant G as Gateway.local
    participant S as Desktop services<br/>(queue, runs, jobs, review)
    participant A as remote-audit.jsonl

    CC->>H: POST /mcp tools/call huntgry_tailor_job<br/>Authorization: Bearer token
    H->>H: path, loopback Host, no Origin,<br/>token (constant time), POST, ≤ 256 KiB
    alt a guard fails
        H-->>CC: 401 / 403 / 404 / 405 / 413 (no header value echoed)
    end
    H->>T: new McpServer + stateless transport
    T->>G: local(Claude (MCP), "queue.enqueue", args)
    G->>G: allow-list (LOCAL_COMMANDS), requireCommand,<br/>rate limit (10 s per costly command)
    G->>A: write-ahead entry (deviceId claude-mcp, fsync)
    G->>S: dispatch: requireEnqueueInput → queue.enqueue
    S-->>G: EnqueueResult
    G->>A: outcome entry (ok / error, fsync)
    G-->>T: projected body (phone DTOs)
    T-->>CC: text + structuredContent (or isError with the app's message)
```

Board moves and opening a job:

```mermaid
sequenceDiagram
    autonumber
    participant CC as Claude Code
    participant T as tools.ts
    participant G as Gateway.localMove / localOpen
    participant V as board-view.ts<br/>(buildBoard, moveFor)
    participant S as Board's writes<br/>(updateApplicationTracking, updateSavedJob)
    participant A as remote-audit.jsonl
    participant W as Huntgry window

    CC->>T: huntgry_set_job_status { jobId, status: applied }
    T->>G: localMove(Claude (MCP), target, status)
    G->>V: snapshot → buildBoard → card → planMove
    alt the Board would refuse, or no such job
        G->>A: refusal (board.move, ok: false)
        G-->>CC: isError: "cannot move from … It can move to: …"
    else already there
        G-->>CC: "already in Applied; nothing changed" (no write)
    else a Board move
        G->>A: write-ahead entry (from, to, ids)
        G->>S: the Board's own write (huntgry.json / job file)
        S->>W: applications:changed (the open Board reloads)
        G->>A: outcome entry
        G-->>CC: "Moved … from Ready to apply to Applied."
    end
    CC->>T: huntgry_open_job { jobId }
    T->>G: localOpen → the job's card
    G->>W: restore + focus, mcp:open-job { page: board, applicationId } or { page: jobs, jobId }
    W->>W: openJobLocation → Board drawer / Jobs → Saved drawer (nothing else)
```

## Decisions and alternatives rejected

- **Hosted by the running app, not a separate process.** A stdio shim, or a process that reads the
  workspace directly, would race the open app on `queue.json`, the runs and the jobs. It would
  either duplicate the validators or skip them, and it would bypass the audit log. Going through
  the app's own `Gateway` keeps one writer.
- **Streamable HTTP on loopback, not stdio.** Claude Code starts stdio servers itself. A stdio
  server would therefore be a second Huntgry process (see above), or a shim that forwards to the
  app, which would still need this HTTP endpoint. Claude Desktop needs a stdio shim or a `.mcpb`
  bundle (follow-up).
- **Stateless, one server per request.** No session table to bound, expire or leak. Every tool
  call is a single request/response, and Claude Code accepts JSON answers.
- **No review decisions, no pipeline start, no cancel / stop / delete.** Approving or discarding a
  result, or starting an unattended pipeline that spends money for hours, stays a human decision
  in the app or on the phone. The gateway refuses those names for a local caller (`denied`), not
  just the tool list.
- **Board moves through the Board's own rules.** `huntgry_set_job_status` builds the Board and
  asks `moveFor`, the function behind drag and drop and Move to, then runs the same function the
  Board's IPC call runs. Rejected: writing `huntgry.json` directly (would skip `moveFor`'s rules,
  such as a result waiting for review only being archived or rejected) and a status setter of its
  own (a second copy of `appliedAt` / `archivedAt` handling).
- **Opening a job is a one-purpose event, not navigation.** Rejected: letting Claude navigate to
  any page (it could open the browser or Settings). The event carries a job id or an application
  id, and the renderer accepts only those two shapes.
- **Successful reads are not audited, writes and refusals are.** The phone's reads are audited.
  Claude reads often, and the audit view in Settings shows 200 rows, which would bury the phone's
  commands. Reads are still rate-limited (30 a minute). Refused job lookups (unknown id, rate
  limit) are audited like refused commands.
- **Turning the server off revokes the token.** The registration in Claude Code is a fixed
  loopback URL that stays configured while Huntgry is off. Revoking on off means a program that
  takes the port meanwhile only ever sees a dead token. The cost: after turning it back on, click
  **Add to Claude Code** again. A quit does not revoke (that would force a re-add on every
  launch); see the security model.
- **The same rate limits as a phone.** One costly command every 10 s, one reply every 2 s per run,
  30 reads a minute. They are keyed by caller, so Claude and a phone do not share one budget.
- **A fixed port (39193).** The URL Claude Code registered stays valid across restarts. A port in
  use is reported on the card ("Not running") instead of falling back to a random port that would
  break the registration.
- **Transcripts follow the phone setting.** `huntgry_get_run` leaves out transcripts when Settings →
  Remote control → *Show transcripts on the phone* is off: one switch, one rule.

## Security model

- **Reach:** a listener on `127.0.0.1` only, while the switch is on. Turning it off closes the
  socket, and nothing listens by default.
- **Authentication:** a 256-bit bearer token, compared in constant time over SHA-256 digests (so a
  wrong length takes the same path), and read on every request, so **Regenerate** locks the old
  token out from the next request. It is stored encrypted with `safeStorage`, file mode 0600.
- **DNS rebinding and browsers:** `Host` must be `127.0.0.1:<port>` or `localhost:<port>`. Any
  `Origin` or `Sec-Fetch-Site` header (which browsers send) is refused, even with the right token.
  `Sec-Fetch-Mode` alone is allowed: Node's fetch, which Claude Code and the SDK use, sends it.
- **Size, time and load:** 256 KiB per request, 10 s for headers (checked every second), 30 s for
  a request, at most 8 requests at once and 32 sockets; refusals close their connection and are
  logged once per reason per 10 s.
- **Backend budget:** the 8-request cap also counts backend calls still running for a caller
  that hung up, so a closed socket does not free a slot while its work continues.
- **Admission and shutdown:** a call is admitted once its whole body arrived and the token still
  matches. On quit or when the switch goes off, local writes are refused at their commit
  boundary (before their write-ahead entry) from then on, the server stops admitting and drains
  admitted calls (up to 30 s), and then every write already past its write-ahead entry is waited
  for until its outcome is recorded (no deadline), before the queue and the runs stop.
- **Secrets:** the token is never logged, never written to the audit log, never shown in an error,
  and never crosses IPC. The card shows it masked. **Add to Claude Code** hands it to `claude` on
  stdin (`mcp add-json … -`), never as an argument. `claude` output is scrubbed before it is shown.
- **Where the token still is, in plain text:**
  - Claude Code's own config (`~/.claude.json`, or the chosen account's folder). That is where
    Claude Code keeps every MCP header. Anything that can read your home folder can read it, just
    as it can read Claude Code's own credentials. **Regenerate token** revokes it.
  - The **Copy command** fallback. The command is on the clipboard, which clipboard managers and
    apps you allow can read. Once run in a terminal, it is in the shell history and, while
    `claude` runs, in the process list. Prefer **Add to Claude Code**. If you paste the command,
    start it with a space (zsh `HIST_IGNORE_SPACE`, bash `HISTCONTROL=ignorespace`) or delete the
    history line, and regenerate the token if it leaked.
- **Server identity:** Claude Code cannot authenticate which local program answers on
  `127.0.0.1:39193`. While Huntgry holds the port, another program cannot bind it. While Huntgry
  is turned off the token is already revoked. Two windows remain open: while the app is not
  running (quit, crash) and after a failed bind ("Not running" on the card), a program that takes
  the port receives the still-valid token from Claude Code. If the card says the port is in use,
  find what holds it and regenerate the token.
- **What Claude can do:** only `LOCAL_COMMANDS`, through the same validators as the phone, plus
  Board moves the Board itself allows (through its own write path, audited, 20 a minute) and
  showing one job in the window. Huntgry still never submits an application, and a Board move
  never submits anything: "applied" is a status the owner records.
- **Untrusted text:** job descriptions are text from job boards. `huntgry_get_job` wraps them in
  `<job-description>` and the server's instructions tell Claude to treat them as data.

## How to test

```bash
npx vitest run src/main/mcp src/main/remote/gateway-local.test.ts src/renderer/src/pages/settings/ClaudeMcpCard.test.tsx
npx electron-vite build && npx playwright test -c e2e/playwright.config.ts e2e/tests/settings-mcp.spec.ts
```

- `gateway-local.test.ts`: the allow-list, refusals audited without a service call, validators,
  rate limits, write-ahead and outcome entries as Claude (MCP), no workspace open.
- `tools.test.ts`: the tool list, annotations and input schemas, then every tool through the SDK's
  in-memory transport against the real gateway with fake services. Errors come back as `isError`
  with the app's messages, and no `params`, session or folder leaks.
- `http.test.ts`: the guards on raw requests (no or wrong token, foreign `Host`, `Origin`, GET,
  413, 400, 404), then the SDK client over Streamable HTTP on an ephemeral port. A write lands in
  the audit log and the token does not. Regenerating locks the old token out, and a closed
  server refuses connections.
- `token.test.ts`, `claude.test.ts`, `settings.test.ts`: the token at rest; the exact
  `claude mcp` arguments, the token only on stdin, a foreign `huntgry` left alone, a failed add
  keeping a working registration; the switch's defaults and concurrent Settings writes.
- `http.test.ts` also covers a rotation while the body arrives, the concurrency budget, sampled
  refusal logs, and `close()` waiting for a write paused between its audit entry and its service
  call (and giving up after `drainMs`).
- `ClaudeMcpCard.test.tsx` and `e2e/tests/settings-mcp.spec.ts`: off by default with nothing
  listening; on, **Add to Claude Code** runs `claude mcp remove` then `claude mcp add` with the
  URL and token on stdin; the token works and the guards hold from outside the app; a write is
  audited; **Regenerate** locks the old token out; off closes the listener and revokes the token.

By hand: Settings → **Claude (MCP)** → turn it on → **Add to Claude Code** → in a new Claude Code
session run `/mcp` or `claude mcp list` (it shows `huntgry … ✔ Connected`), and ask "what's on my
Huntgry board?".

![Before: Settings had no Claude (MCP) section](193-images/before-settings.png)
![After: the card, off by default](193-images/after-off.png)
![After: on and added to Claude Code](193-images/after-on.png)

- `tools.test.ts` (Board): numbered jobs with Board status, applied date and match score; the
  `boardStatus` filter; the Board as a numbered list with an application that has no saved job;
  `huntgry_set_job_status` writing the same `huntgry.json` fields as the Board (real folders, the
  real `updateTracking`), idempotent, audited, refreshing the Board; refusals for moves the Board
  refuses (Applied → To do, a saved job → Applied, Ready to submit → Applied), unknown jobs,
  applications and statuses; dismiss and restore of a saved job; `huntgry_open_job` for both
  targets. `gateway-local.test.ts`: 20 moves a minute, a no-op not counted, no board service.
  `navigation.test.ts`: `openJobLocation` accepts only its two shapes.
- `e2e/tests/mcp-board.spec.ts`: in the built app, Claude's move shows on the open Board without
  a reload, the fields match a Board move made with the Board's own menu, refusals and audit,
  and `huntgry_open_job` restores a minimized window and opens the Saved drawer or the Board
  drawer.

- Review round 2: `gateway-local.test.ts` (a card changing during the write-ahead fsync is not
  moved; moves of one card serialized; `stopLocal` refuses uncommitted writes and waits for
  committed ones), `tools.test.ts` (unknown status through `callTool` with its message and audit;
  one-read job detail; a 150-character saved job id through list, get, status and open; a
  dismissed job `not-started` in Archived; open outcomes, repeat and cooldown, outside the read
  budget; a failed read-back after a done move), `open-window.test.ts` (shell window only, an
  answer or `unconfirmed`), `http.test.ts` (a hung-up caller keeps its slot while its backend work
  runs), `claude.test.ts` / `registrations.test.ts` (a foreign loopback entry left alone, per
  account evidence, an older CLI without stdin), `navigation.test.ts` (`openJobDecision`), and
  `mcp-board.spec.ts` (open while the profile has unsaved edits: `pending`, then `busy`, Keep
  editing stays).

## Follow-ups

- Claude Desktop: a stdio shim, or a `.mcpb` bundle that forwards to this endpoint.
- Review decisions over MCP behind an explicit opt-in (the owner chooses it in Settings).
- A port field on the card for machines where 39193 is taken (today: `settings.json` →
  `mcp.port`).
