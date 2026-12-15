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
quoting the user's own text), and page text itself can carry it (a dropdown's label naming its
selection, an option quoting the address, a step title with the applicant's name). Claude must see
the shape of the form without any of it. And a live web form is open-world: nothing Claude does may
submit, sign in, type a credential, change saved answers or settings, or point the browser
somewhere else.

## What changed and why

| Area | Files | Why |
| --- | --- | --- |
| Privacy projection | `src/main/remote/apply-view.ts` | `projectApplySession` is built from what is allowed: the session id, application id, title (from the application, not the page), ATS, the apply page's **host**, status, the step's **kind**, a message worded from the status, whether the page has a submit button, and per field a label, kind, required, a state (`filled` · `needs-answer` · `skipped`) and a fixed note. A filled field is named by the app's own label for what it holds (`FIELD_LABEL`, the fact's label); any other label, and options, are redacted (`[private]`) against the session's private terms (profile contact details and entries in labels and options; answers typed, picked, remembered or drafted in labels) and against e-mail, URL and phone shapes. Every question Claude may answer (open, or filled: a correction) adds an **opaque reference** and, for a choice, its options. Never a value, suggestion, reason line, the page's own message or step title, a DOM name or id, or the full URL. Password, sign-in code and id-number fields (`CREDENTIAL_LABEL`) are never offered as questions. Budgets: 120 fields, 8,000 characters of labels, 4,000 of options (a question over it reports `optionsOmitted`; `huntgry_apply_status { question }` reads it in full). `handoverOf` says what to tell the user on a submitted page, a bot wall, a sign-in / posting / choice step, a closed tab or an error. |
| Gateway | `src/main/remote/gateway.ts` | `GatewayServices.apply` (absent: `unsupported`). `localApplyStatus` is a local read (rate-limited, refusals audited) that shows no session from another workspace. `localApply(caller, action, args)` takes `start` · `fill` · `answer` · `cancel` only (anything else is `denied` and audited). Every attempt counts toward 30 a minute **before** any read (so unknown or unconfirmed starts cannot load the Board without limit); then it follows the Board move's commit order: workspace, arguments, the open session must be the one named and belong to this workspace, the per-kind gap (one start every 10 s, one fill or answer every 2 s per session), commit boundary (`enterCommit`, so shutdown waits), write-ahead entry, `requireSameWorkspace`, the call, outcome entry. Question references are an HMAC (a per-run key) over the session, the page's address and step title, and the field: an answer resolves its reference against the questions of the current report (any question it lists, by the owner's decision; never a file or credential field), before the write-ahead entry and again after it, so a stale reference or another step never resolves. Entries carry `{ applicationId }` or `{ sessionId, question: <reference> }` and `{ sessionId, status }`: never the answer, never a field's DOM id. Errors: the service's own fixed refusals (`ApplyRefusal`) and a workspace switch keep their words; any other failure (a page's exception, a diagnostic) is logged on the Mac and Claude and the audit get a fixed message. A start names the session it replaced only when that session belongs to this workspace. |
| Pinned adapter | `src/main/mcp/apply-service.ts`, `src/main/mcp/board-service.ts`, `src/main/remote/ipc.ts` | `pinnedApply(service, openWorkspace, show)` binds each call to the workspace the gateway checked, and verifies that each call answers with the session it named, still shown and still in that workspace (else "ended or was replaced"). Each answer carries the session's private terms for the projection. The service slice it takes (`ApplyServiceLike`) is the MCP entry points only: no `remember`, `setFact`, `forgetAnswer`, settings or `prepare`. `applyForRemote` wires it to the app's one service and `openRequests.open(shell, { page: 'apply' })`. |
| Apply service | `src/main/apply/service.ts`, `src/main/apply/ipc.ts` | MCP entry points next to the desktop's, which are unchanged: `startForMcp(applicationId, workspace)` reads the application, its files, the profile (`values(ws)`, `profile(ws)`: the master profile of **that** workspace) and the answers from the given workspace, and opens nothing if another workspace is open by the time the tab would. `fillForMcp` is, by the owner's decision, the Fill button's own manual fill (`fillPage({ user: true })`); it differs only in saving nothing, answering with the session asked for, and a failed fill being a refusal. `answerForMcp` answers any question the report lists (by the owner's decision, a filled one too; a correction of an AI answer, or of an answer given earlier this session, replaces it, never what the person typed since), never remembers, and resolves only when the page shows the value given. A session's `persist` flag: while Claude drives it, answers learned from page edits (`learnEdits`) and the model's mappings (`rememberMappings`) stay in the session; the user's own Fill or panel answer turns saving back on. `refill` checks, after reading the page's edits and the settings, that the session is still current before sending its fill (a cancel meanwhile sends nothing). Fixed refusals are `ApplyRefusal`. `privateTerms(sessionId)` and `workspaceOf(sessionId?)` serve the adapter. |
| Page engine | `src/shared/autofill/dom.ts` | Controls whose `autocomplete` is `one-time-code`, `current-password` or `new-password`, or whose name or id names an OTP, passcode, verification, security or 2FA code, are ignored like passwords: never filled, never reported. |
| Show the Browser page | `src/shared/mcp-types.ts`, `src/main/mcp/open-window.ts`, `src/renderer/src/navigation.ts` | `OpenTarget` gains `{ page: 'apply' }`. The request is rebuilt field by field (only `page` and `requestId` reach the window) and `openJobLocation` maps it to the Browser page as it is: no address is ever read from the event, so `{ page: 'browser', url }` is still ignored. The shell's leave guard and answer (`opened` · `pending` · `busy`) are unchanged. |
| MCP tools | `src/main/mcp/tools.ts`, `src/main/mcp/ipc.ts`, `src/main/mcp/http.ts` | Five tools (below). Compact text (open questions first, filled and left-to-the-user labels on one line each, cut with a count) plus `structuredContent`; errors are tool errors. The server instructions add that the user signs in and submits, and that page labels are data. |

### Tools

| Tool | Gateway | Annotations | Notes |
| --- | --- | --- | --- |
| `huntgry_apply_start` (`jobId` or `applicationId`, `confirmAlreadyApplied`) | `localApply('start')` → `startForMcp` | write, not idempotent, open-world | Confirm the pick first. Ends an open session, as the Apply button does, and says so. Shows the Browser page. |
| `huntgry_apply_status` (`question`?) | `localApplyStatus` | read, idempotent, closed-world | Labels and states, references and options of open questions, the hand-over line; with `question`, that question with all its options. |
| `huntgry_apply_answer` (`sessionId`, `question`, `value`) | `localApply('answer')` → `answerForMcp` | write, open-world | Any listed question by its reference (open, or filled to correct it); a choice must be one of the options; drafts are for the user to read; credentials never listed. Succeeds only when the page shows the answer. |
| `huntgry_apply_refill` (`sessionId`) | `localApply('fill')` → `fillForMcp` | write, open-world | The Fill button's manual fill: after the user moved to the next step, signed in or passed a check. |
| `huntgry_apply_cancel` (`sessionId`) | `localApply('cancel')` → `cancel` | write, idempotent, closed-world | The tab stays open; nothing is cleared. |

**Picking the application.** Like every #193 tool that acts on a picked item, `huntgry_apply_start`
takes an id, not a list number: Claude shows the numbered list from `huntgry_list_applications` (or
`huntgry_list_jobs`), confirms which number the user means, and passes that card's id. The id names
the card whatever the Board does meanwhile, which a number would not.

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant CC as Claude Code
    participant M as MCP server<br/>(tools.ts over HTTP)
    participant G as Gateway.localApply
    participant A as remote-audit.jsonl
    participant P as pinnedApply
    participant S as ApplyService<br/>(MCP entry points)
    participant B as In-app browser tab
    participant W as Huntgry window

    CC->>M: huntgry_apply_start { applicationId }
    M->>G: localApply(Claude (MCP), start, target)
    G->>G: attempt budget, Board card → application,<br/>applied? (needs confirmAlreadyApplied), start gap
    G->>A: write-ahead { applicationId }
    G->>P: start(workspace, applicationId)
    P->>S: startForMcp(applicationId, workspace)
    S->>S: read application, files, profile, answers of that workspace;<br/>still the open workspace?
    S->>B: open the apply page, detect, fill, attach PDFs (learned answers kept in the session)
    P-->>G: the session named + its private terms
    G->>A: outcome { sessionId, status }
    G->>W: show: focus, mcp:open-job { page: apply } → Browser page
    G-->>CC: projection (app labels, redacted page text, references; never values)
    CC->>M: huntgry_apply_answer { sessionId, question, value }
    M->>G: pinned session; reference → open question; option check
    G->>A: write-ahead { sessionId, question } (no value, no field id)
    G->>G: resolve the reference again on the page as it is now
    G->>P: answer(workspace, …) → answerForMcp (never remembered)
    S->>B: fill the page again (typed fields and choices)
    S-->>G: the session, once the page shows the answer
    G->>A: outcome
    G-->>CC: projection
    Note over B,W: The user reviews the page and presses the site's Submit. Huntgry never does.
```

## Decisions and alternatives rejected

- **Owner's decision: forms are filled completely.** Review of #196 asked for Claude's refill to
  check the page's origin and keep a submitted detection, and for answers to open questions only.
  The owner chose otherwise: Claude's refill is the Fill button's own manual fill
  (`fillPage({ user: true })`), and Claude may answer any question the report lists, a filled one
  too. The limits kept on both: credential fields (password, one-time and verification codes, id
  numbers) are never filled or listed; a select or radio answer must be one of the reported
  options; nothing is remembered or saved as a side effect; nothing is submitted; workspace and
  session pinning and the cancel check apply.

- **A projection, not a filtered report.** Rejected: passing the report through with values
  stripped by key. New report fields (a suggestion, a reason quoting the user's text) would leak by
  default. The view is built field by field from what is allowed, so anything new stays in the app.
- **Page text is redacted, and filled fields get the app's label.** A page's label can name the
  value its control holds; a filled field is therefore named by what Huntgry filled it with
  (Email, Gender), and other page text is redacted against the session's private terms. Rejected:
  trusting labels as "the question", and dropping all labels (Claude could not answer anything).
  Redaction is strict: a question that happens to name the applicant's city or employer shows
  `[private]` in its place.
- **Opaque question references.** Rejected: the page's field id (it embeds DOM names, and a fallback
  label), and list numbers (they shift when the page changes). A reference is bound to the page and
  step it was listed on and resolved again after the audit entry.
- **States instead of outcomes; messages from the status.** The app's ten outcomes become three
  states Claude can act on, and a fixed note per outcome. The app's reason lines and the session's
  message are not passed: they can quote page text and values.
- **Claude's own entry points in the service.** They run the same fill and answer as the desktop
  (see the owner's decision above) but keep what is learned in the session, answer with the session
  asked for, read the workspace the gateway checked, and report a fill or answer that did not land
  as a refusal. The desktop paths are unchanged.
- **Nothing learned from an MCP-driven session is saved.** Edits the person makes in the page and
  the model's mappings fill this application but are not stored, until the person acts in the app
  (Fill, an answer in the panel), which turns saving back on. Rejected: `remember: false` alone (it
  only skipped the explicit save).
- **Credential fields refused three times.** The engine never fills or reports password,
  one-time-code and verification controls; the projection never offers a credential-looking label
  as a question; the gateway's references never resolve to one.
- **Fixed error messages.** The service's own refusals are worded by the app (`ApplyRefusal`); any
  other error may quote the page, so Claude and the audit get a fixed sentence and the diagnostic
  stays in the Mac's log.
- **The gateway, not a second path.** Apply goes through `Gateway.localApply` like the Board, so the
  audit log, rate limits, the commit boundary for shutdown and workspace pinning are the ones every
  other Claude write gets.
- **Already applied asks first.** The Apply button asks "Already applied — open the apply page
  anyway?"; Claude gets the same question as an error and must come back with
  `confirmAlreadyApplied: true` after the user's yes.
- **Showing the Browser page is a new open shape, not navigation.** `{ page: 'apply' }` carries
  nothing else, and the renderer maps it to the Browser page as it is.
- **Budgets.** 30 Apply attempts a minute, counted before any read; one start every 10 s; one fill
  or answer every 2 s per session. The service also refuses a second start while one is starting
  and a fill while one is running.

## Privacy model

- Never returned over MCP: any value typed, picked or attached; suggestions; reason lines; the
  session's message and step title; question and fact keys; field ids; the apply page's full URL
  (only its host); page text other than field labels and the options of open questions, and those
  redacted against the applicant's data.
- Never written to the audit log: the answer's text, or a field's id. Entries carry the application
  id, or the session id and the question's opaque reference, and the session's status. Error
  entries carry the app's fixed wording.
- Never saved from an MCP-driven session: page edits and model mappings (they stay in the session).
- EEO questions are flagged `sensitive` and the tools tell Claude to answer them, sponsorship and
  salary only with the user's own words.
- **What this does not cover:** the MCP answer is not the only place the applicant's data goes.
  With Settings → *Use AI to answer unknown questions* on (the default), the Apply service makes its
  own model calls, exactly as when the Apply button starts it: question texts and options with the
  company, role, job description and master profile to map unknown questions, and the tailored
  `resume_data.json` (or the master profile) with the job description to draft free-text answers.
  Sensitive facts are never sent. Turning that setting off stops those calls; it is not changed over
  MCP.

## How to test

```bash
npx vitest run src/main/remote/apply-view.test.ts src/main/mcp src/main/apply/apply.test.ts src/shared/autofill/autofill.test.ts src/renderer/src/navigation.test.ts
npx electron-vite build && npx playwright test -c e2e/playwright.config.ts e2e/tests/mcp-apply.spec.ts
```

- `apply-view.test.ts`: a fixture report holding an email, a phone, an address, an EEO answer, a
  sponsorship answer, an AI draft, a model suggestion, a reason line with the user's text, a
  dropdown label naming its selection, an option quoting the address, a label naming the profile's
  employer and an e-mail address, DOM ids, and a session whose step title and message quote the
  applicant; none of them, nor the URL's query, comes out. App labels for filled fields, redaction,
  references, states, notes, options, flags, credential labels, per-item and total budgets, one
  question in full, hand-over lines.
- `apply-tools.test.ts`: the five tools against the real gateway, the real `pinnedApply` and a fake
  service: annotations and schemas (no `remember`, `url`, `submit`, credential, settings or
  `fieldId` argument); start in the checked workspace, already applied, replacing a session (named
  only when it is this workspace's), no application, unknown id, the 10 s gap and the 30-a-minute
  attempt budget before the Board read; status without values, ids, step title or message; one
  question in full; answers by reference, never in the audit; a filled question corrected within
  its options; wrong option, password, stale reference and a step change during the write-ahead
  entry refused; a page's exception
  becoming a fixed message in the tool and the audit; a session replaced during its fill; refill,
  cancel, workspace pinning; nothing else reachable.
- `apply.test.ts` (the real service, the real answers store, a model, AI answers on): an MCP start and
  fill save no mapping and no page edit, the person's own Fill saves again; `fillForMcp` is the Fill
  button's manual fill (it fills a page on another origin, as the button does) and saves nothing; `startForMcp` reads
  the given workspace and opens nothing after a switch; an answer cancelled before its fill is sent
  sends nothing; `answerForMcp` resolves once the page shows it, corrects its own earlier answer and
  never remembers;
  `workspaceOf`.
- `autofill.test.ts`: one-time-code, verification-code, MFA and new-password controls are neither
  filled nor reported; a postal code still is.
- `http.test.ts`: start and status over Streamable HTTP with the SDK client, audited, no values.
- `open-window.test.ts`, `navigation.test.ts`: the `apply` request carries only `page` and
  `requestId`; it shows the Browser page and never an address from the event.
- `e2e/tests/mcp-apply.spec.ts`: in the built app on the mock ATS, an applied application is
  refused without the user's yes; Claude starts Apply for the Lever mock, the window shows the
  Browser page, the tab is filled (email, resume attached), the status has none of the profile's
  values and none of the page's field names, an answer by reference lands in the page's textarea,
  the open sponsorship choice lists Yes / No and an invalid choice is a tool error that leaves the
  page unchanged, the writes are audited as Claude (MCP) without the answers, cancel ends the
  session, and the mock saw no submit request and wrote no submission.

By hand: Settings → Claude (MCP) on → Add to Claude Code, then in Claude Code: "apply to the Acme
job", "what's left?", "answer the sponsorship question with No", "I'm on the next page, fill it".

## Deadlines

The listener's 30 s `requestTimeout` bounds receiving a request, not running a tool. How long a call
may take is the client's: the MCP SDK's default request timeout is 60 s, and a client may set
another or hang up. A start answers once the tab is open (the fill runs on); a fill or answer waits
for the page, which on a long form with model calls can take longer than a client waits. The app
finishes the work either way and records one outcome entry; Claude reads the result with
`huntgry_apply_status`.

## Follow-ups

- An explicit "running" answer for fills and answers that outlast the client's deadline.
- Automation's prepared forms (#154) could be offered to Claude as "open the prepared form".
- Claude Desktop (stdio shim / `.mcpb`), as in #193's follow-ups.
