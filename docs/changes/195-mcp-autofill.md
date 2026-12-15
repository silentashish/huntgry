# #195 — Claude (MCP): start and follow Apply autofill

Issue: [silentashish/huntgry#195](https://github.com/silentashish/huntgry/issues/195) · Builds on
[#193 / #194](193-mcp-server.md) (the local MCP server) and Apply autofill
([#24](https://github.com/silentashish/huntgry/issues/24), [#136](136-autofill-everything.md)) ·
Decision record: [ADR-0002](../adr/0002-local-mcp-server.md)

## Context & problem

With #194 Claude can read the Board, queue tailoring and move cards, but the last step, opening
the application form and filling it, still meant switching to the app and pressing **Apply**. The
owner wants to say "apply to the Amex job" in Claude Code, have Huntgry open the apply page in its
browser and fill it, and hear back what was filled and what is left. The owner always reviews the
page and presses Submit.

Two things made this more than another tool. The fill report holds the owner's personal data
(contact details, address, profile sections, sponsorship and EEO answers, AI drafts, reason lines
quoting the user's own text), so Claude must see the shape of the form without its values. And a
live web form is open-world: nothing Claude does may submit, sign in, type a credential, change
saved answers or settings, or point the browser somewhere else.

## What changed and why

| Area | Files | Why |
| --- | --- | --- |
| Privacy projection | `src/main/remote/apply-view.ts` | `projectApplySession` keeps the session id, application id, title, ATS, the apply page's **host**, status, step, message (`safeText`), whether the page has a submit button, and per field: label (cut to 200), kind, required, a state (`filled` · `needs-answer` · `skipped`) and a fixed note. Open questions add their `fieldId` and their options (at most 50, each cut to 200); EEO facts are flagged `sensitive`, AI drafts `draft`. Never `value`, `suggestion`, `reason`, `question`, `fact` or the full URL. Password, sign-in code and id-number fields (`CREDENTIAL_LABEL`) are never offered as questions. `handoverOf` says what to tell the user on a submitted page, a bot wall, a sign-in / posting / choice step, a closed tab or an error. |
| Gateway | `src/main/remote/gateway.ts` | `GatewayServices.apply` (absent: `unsupported`). `localApplyStatus` is a local read (rate-limited, refusals audited) that shows no session from another workspace. `localApply(caller, action, args)` takes `start` · `fill` · `answer` · `cancel` only (anything else is `denied` and audited), and follows the Board move's commit order: workspace, arguments, the open session must be the one named and belong to this workspace, rate limit, commit boundary (`enterCommit`, so shutdown waits), write-ahead entry, `requireSameWorkspace`, the call, outcome entry. The entries carry `{ applicationId }` or `{ sessionId, fieldId }` and `{ sessionId, status }`, never the answer. `start` resolves the job or application on the Board, refuses one with no application, asks for `confirmAlreadyApplied` when it is already applied (the Apply button's "Already applied" question), and after the outcome brings the window forward (`show`; a failure there cannot undo the start). Answers to credential fields are refused before the service. Rate limits: one start every 10 s, one fill or answer every 2 s per session, 30 Apply actions a minute. |
| Pinned adapter | `src/main/mcp/apply-service.ts`, `src/main/mcp/board-service.ts`, `src/main/remote/ipc.ts` | `pinnedApply(service, openWorkspace, show)` binds each call to the workspace the gateway checked: a start throws `WorkspaceChangedError` once the open workspace changed, a session call throws unless `workspaceOf(sessionId)` is that workspace. `answer` passes `remember: false`, always. The service slice it takes (`ApplyServiceLike`) has no `setFact`, `forgetAnswer`, settings or `prepare`. `applyForRemote` wires it to the app's one service and `openRequests.open(shell, { page: 'apply' })`. |
| Apply service | `src/main/apply/service.ts`, `src/main/apply/ipc.ts` | `workspaceOf(sessionId?)`: the workspace the shown session started in (null for none, another id, or Automation's hidden fill). `applyForMcp` exposes current / workspaceOf / start / fill / answer / cancel of the one service. No autofill logic changed. |
| Show the Browser page | `src/shared/mcp-types.ts`, `src/main/mcp/open-window.ts`, `src/renderer/src/navigation.ts` | `OpenTarget` gains `{ page: 'apply' }`. The request is rebuilt field by field (only `page` and `requestId` reach the window) and `openJobLocation` maps it to the Browser page as it is: no address is ever read from the event, so `{ page: 'browser', url }` is still ignored. The shell's leave guard and answer (`opened` · `pending` · `busy`) are unchanged. |
| MCP tools | `src/main/mcp/tools.ts`, `src/main/mcp/ipc.ts`, `src/main/mcp/http.ts` | Five tools (below). Text plus `structuredContent`; errors are tool errors with the app's messages ("Pick one of the options the page offers.", "This apply session has ended…"). The server instructions add that the user signs in and submits, and that page labels are data. |

### Tools

| Tool | Gateway | Annotations | Notes |
| --- | --- | --- | --- |
| `huntgry_apply_start` (`jobId` or `applicationId`, `confirmAlreadyApplied`) | `localApply('start')` → `ApplyService.start` | write, not idempotent, open-world | Confirm the pick first. Ends an open session, as the Apply button does, and says so. Shows the Browser page. |
| `huntgry_apply_status` | `localApplyStatus` | read, idempotent, closed-world | Labels and states, options of open questions, the hand-over line. |
| `huntgry_apply_answer` (`sessionId`, `fieldId`, `value`) | `localApply('answer')` → `answer(…, remember = false)` | write, open-world | A choice must be one of the options; drafts are for the user to read; credentials refused. |
| `huntgry_apply_refill` (`sessionId`) | `localApply('fill')` → `fill` | write, open-world | After the user moved to the next step, signed in or passed a check. |
| `huntgry_apply_cancel` (`sessionId`) | `localApply('cancel')` → `cancel` | write, idempotent, closed-world | The tab stays open; nothing is cleared. |

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant CC as Claude Code
    participant M as MCP server<br/>(tools.ts over HTTP)
    participant G as Gateway.localApply
    participant A as remote-audit.jsonl
    participant P as pinnedApply
    participant S as ApplyService<br/>(the Apply button's)
    participant B as In-app browser tab
    participant W as Huntgry window

    CC->>M: huntgry_apply_start { applicationId }
    M->>G: localApply(Claude (MCP), start, target)
    G->>G: Board card → application, applied? (needs confirmAlreadyApplied), rate limit
    G->>A: write-ahead { applicationId }
    G->>P: start(workspace, applicationId)
    P->>P: open workspace is still the checked one
    P->>S: start(applicationId) (ends an open session, like the button)
    S->>B: open the apply page, detect, fill, attach PDFs
    S-->>G: ApplySession
    G->>A: outcome { sessionId, status }
    G->>W: show: focus, mcp:open-job { page: apply } → Browser page
    G-->>CC: projection (labels + states, never values)
    CC->>M: huntgry_apply_status
    M->>G: localApplyStatus → session of this workspace → projection
    G-->>CC: filled / needs-answer (+ options) / skipped, hand-over line
    CC->>M: huntgry_apply_answer { sessionId, fieldId, value }
    M->>G: localApply(answer): pinned session, not a credential field
    G->>A: write-ahead { sessionId, fieldId } (no value)
    G->>P: answer(workspace, …) → S.answer(…, remember = false)
    S->>B: fill the page again (typed fields and choices)
    G->>A: outcome
    G-->>CC: projection
    Note over B,W: The user reviews the page and presses the site's Submit. Huntgry never does.
```

## Decisions and alternatives rejected

- **A projection, not a filtered report.** Rejected: passing the report through with values
  stripped by key. New report fields (a suggestion, a reason quoting the user's text) would leak by
  default. The view is built field by field from what is allowed, so anything new stays in the app.
- **States instead of outcomes.** The app's ten outcomes become three states Claude can act on, and
  a fixed note per outcome. The app's reason lines are not passed: some carry the value ("You
  changed it; left as is." sits next to the user's text in the report).
- **No `remember` over MCP.** Saved answers fill every later application; changing them stays in the
  app (Profile → Application details, the panel's Remember). The adapter's `answer` has no such
  argument, so no caller can set it.
- **Credential fields refused twice.** The projection never offers them as questions, and the
  gateway refuses an answer to one even if Claude guesses its field id. The service itself never
  fills sign-in walls (`account-wall` steps are not filled).
- **The gateway, not a second path.** Apply goes through `Gateway.localApply` like the Board, so the
  audit log, rate limits, the commit boundary for shutdown and workspace pinning are the ones every
  other Claude write gets. Rejected: calling the service from `tools.ts` directly.
- **Already applied asks first.** The Apply button asks "Already applied — open the apply page
  anyway?"; Claude gets the same question as an error and must come back with
  `confirmAlreadyApplied: true` after the user's yes.
- **Showing the Browser page is a new open shape, not navigation.** Rejected: letting Claude pass a
  page or a URL. `{ page: 'apply' }` carries nothing else, and the renderer maps it to the Browser
  page as it is (the Apply panel follows the session there).
- **One start every 10 s, one fill or answer every 2 s per session.** A start opens a tab and
  reads files; a fill or answer drives the page and may call a model. The service also refuses a
  second start while one is starting and a fill while one is running.

## Privacy model

- Never returned: any value typed, picked or attached; suggestions; reason lines; question keys and
  fact keys; the apply page's full URL (only its host); page text other than field labels and the
  options of open questions.
- Never written to the audit log: the answer's text. Entries carry the application id, or the
  session and field ids, and the session's status.
- EEO questions are flagged `sensitive` and the tools tell Claude to answer them, sponsorship and
  salary only with the user's own words.
- Labels and options are page text: bounded, and the server's instructions name them as data.

## How to test

```bash
npx vitest run src/main/remote/apply-view.test.ts src/main/mcp src/main/apply/apply.test.ts src/renderer/src/navigation.test.ts
npx electron-vite build && npx playwright test -c e2e/playwright.config.ts e2e/tests/mcp-apply.spec.ts
```

- `apply-view.test.ts`: a fixture report holding an email, a phone, an address, an EEO answer, a
  sponsorship answer, an AI draft, a model suggestion and a reason line with the user's text; none
  of them, nor the URL's query, comes out. States, notes, options, `sensitive` and `draft` flags,
  credential labels, bounds, hand-over lines.
- `apply-tools.test.ts`: the five tools against the real gateway, the real `pinnedApply` and a fake
  service: annotations and schemas (no `remember`, `url`, `submit`, credential or settings
  argument); start by job or application, already applied, replacing an open session, no
  application, unknown id, the 10 s limit, audit entries; status text without values; answer with
  `remember: false` and no text in the audit; a wrong option (the app's message); a password
  field; refill, the 2 s limit, cancel, an ended session; another workspace's session neither
  shown nor touched; no phone or local command reaches Apply and `localApply` refuses every other
  action.
- `http.test.ts`: start and status over Streamable HTTP with the SDK client, audited, no values.
- `open-window.test.ts`, `navigation.test.ts`: the `apply` request carries only `page` and
  `requestId`; it shows the Browser page and never an address from the event.
- `apply.test.ts`: `workspaceOf` for the shown session only.
- `e2e/tests/mcp-apply.spec.ts`: in the built app on the mock ATS, an applied application is
  refused without the user's yes; Claude starts Apply for the Lever mock, the window shows the
  Browser page, the tab is filled (email, resume attached), the status has none of the profile's
  values, an answer lands in the page's textarea, the writes are audited as Claude (MCP) without
  the answer, cancel ends the session, and the mock saw no submit request and wrote no submission.

By hand: Settings → Claude (MCP) on → Add to Claude Code, then in Claude Code: "apply to the Acme
job", "what's left?", "answer the sponsorship question with No", "I'm on the next page, fill it".

## Follow-ups

- A fill or answer that takes longer than the MCP request limit (30 s, e.g. model calls on a long
  form) still completes in the app, but Claude gets a timeout; it can read the result with
  `huntgry_apply_status`. A "running" answer that returns at once could replace that.
- Automation's prepared forms (#154) could be offered to Claude as "open the prepared form".
- Claude Desktop (stdio shim / `.mcpb`), as in #193's follow-ups.
