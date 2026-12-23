# Architecture — dsh-dot-mcp

One sentence: **a thin, honest relay between ChatGPT ("dot") and the DeepSeek
Harness host.** The bridge owns no judgement of its own about goals, approvals,
secrets, or execution policy — where such judgement existed it was deleted, and
what remains is a mapping onto host services plus the smallest state needed to
await a human.

This page is a **map, not the territory**: every claim below was taken from
`src/` and every number is `wc -l` of the file it names. When prose and code
disagree, the code is right (the last section says what that cost once).

## Shape

```
MCP clients ────── 13 core / 15 full ──▶ mcp.ts        the server object (15)
                                          │
                                          ▼
                                       tools.ts       the 15 declarations + zod
                                          │  safe() from mcp-result.ts (47)
                                          ▼
                                     bridge.ts        the facade the tools map onto:
                                     (1978)           sessions · views · results · native goals
                                          │           · workspace boundary · request ids
        ┌──────────────┬──────────────────┼───────────────────┬────────────────────┐
        ▼              ▼                  ▼                   ▼                    ▼
  goal-native.ts  ask-relay.ts     session-facts.ts    result-schema.ts    workspace-guard.ts
  (353)           (643)            (485)               (382)               (126)
  native goal     park + report    fold the event      goal/turn summary +      one mutable
  mapping         approvals &      log into facts      evidence ids/             session per
  (ctx.goals)     questions        (pure)              tests/commits         workspace + queue
        │              │                                      │                    │
        │              │                  │                   │                    │
        │              │                  ▼                   ▼                    ▼
   ────────────────────────────────────────────────────────────────────────────────────
   errors.ts (32) the wire error vocabulary · session-read.ts (149) the list/view rows
   status.ts (112) · config.ts (157) · http.ts (170) · log.ts (72) · request-id.ts (88)
   paths.ts (47) · command-classify.ts (209) · session-persistence-compat.ts (45) · version.ts (12)
   result-scope.ts (52) selects one durable goal generation or the latest turn
   request-id-store.ts (57) the goal request_id map's fs sidecar (tmp+rename, 0600)
   message-receipts.ts (84) dsh_send_message delivery receipts: FIFO ≤256/≤64KB, 0600
```

Entry: `index.ts` (99) — the Cordis row: resolve config, build the logger, build
the `Bridge`, register transports (stateless HTTP or stdio), and own the
disposer that closes them.

Measured total: **6654 lines across 33 source files (28 host modules + shared defaults + 3 GUI panel files + message receipts)**. `lib/` is a build product
and is untracked; `npm run build` deletes it before compiling and the release
lane asserts exactly one artifact per source module, so a deleted module cannot
ship as a compiled ghost (the adversarial pass once found those in a deployed
copy).

## Modules: who owns what

| Module | Owns | Depends on |
| --- | --- | --- |
| `tools.ts` | the 15 tool declarations, their zod schemas, and the one Bridge verb each maps onto. One table split by surface (`core` 13 / `full` 15), no state: the wire contract's source side | `bridge`, `mcp-result`, `shared/surface` |
| `mcp-result.ts` | the MCP result convention: one JSON text block per success, `{error:{code,message}}` + `isError` per failure | `errors` |
| `mcp.ts` | the `McpServer` object ChatGPT connects to; no declarations, no handlers | `tools`, `version` |
| `bridge.ts` | the facade: session lifecycle, status/result views, the native-goal verbs, the workspace boundary, request-id replay, and the two thin forwarders `dsh_approve`/`dsh_answer_question` to the relay | everything below |
| `ask-relay.ts` | the human-in-the-loop plane: parking, the two reporting lanes, approval decisions, per-question answers, fail-closed settling, and the log mining that feeds both lanes | `errors`, `session-facts`, `log` |
| `session-read.ts` | the read plane's rows (`LoadedView` included): the list-summary shape, pending counts, row status, the three title sources (live service, cold log fold, zero-I/O cache hint), ISO/truncation | `status`, `dsh-session-title` |
| `goal-native.ts` | the structural mirror of `ctx.goals` (get/create/edit/pause/resume/clear), the wire shape `NativeGoalWire`, host-error → bridge-code translation, the loop-contract constants | `errors` |
| `session-facts.ts` | event folding plus one shared full-output tool outcome used by facts, last-turn calls and the result schema | `command-classify` |
| `result-schema.ts` | current-goal/latest-turn summaries; latest-started test counts, authoritative pack outputs and stable terminal checkpoints; the `ResultSchema` shape | `status`, `session-facts`, `goal-native`, `result-remote`, `result-scope`, `paths` |
| `result-remote.ts` | per-domain remote proof — one scanner each for git pushes, npm publishes and gh releases, with config-change/pending invalidation binding URL, registry, directory and tag to the evidence | `command-classify`, `session-facts`, `paths` |
| `result-scope.ts` | pure durable create-ID boundaries shared by the facade's evidence IDs and the schema; no goal means latest-turn scope | `goal-native`, `session-facts` (types) |
| `credentials.ts` | which provider credentials are configured, where, and their plaintext values (no redaction posture) | — |
| `workspace-guard.ts` | the single-mutable-session lock, the per-workspace operation queue, and the observed-mutation ledger | `paths` |
| `status.ts` | the status vocabulary and its derivation from a state snapshot | — |
| `http.ts` | the stateless MCP HTTP transport, DNS-rebinding/Origin guards, `GET`/`DELETE` → 405 | `config`, `log` |
| `session-persistence-compat.ts` | the pinned host session-persistence API (nothing else reads it) | — |
| `command-classify.ts` | command semantics: display kind (substring) vs evidence kind (anchored) | — |
| `request-id.ts` | the idempotency map (fingerprint + record) and the in-flight coalescer | `errors` |
| `request-id-store.ts` | the goal map's disk sidecar: JSON document, atomic tmp+rename, 0600, best-effort | `request-id` (type) |
| `message-receipts.ts` | delivery receipts for send_message request ids: persisted ledger, 256-row/64KB retention, honest 'evicted' framing | (fs only) |
| `errors.ts` | the wire error vocabulary: `BridgeError` (code + optional details) and its goal-flavoured subclass. A leaf, so any module may raise a coded failure without depending on the facade | — |
| `paths.ts`, `config.ts`, `log.ts`, `version.ts` | path identity/containment, config schema+resolution, the process log, the version read from `package.json` | — |

No cycles: `bridge` is the only hub, and only `index` imports it at runtime
(`tools.ts` and `mcp.ts` take the type only). `errors.ts` is a leaf and imports
nothing.

1.3.0 deleted the wait plane (`waits.ts`, `session-delta.ts`, the `WaitHost`
seam and the per-session poll cursors): the caller polls `dsh_get_task_status`
itself. `next.recommendation` can advise waiting, reviewing, answering,
approving, sending input or reading a completed result.

Splitting rule this tree follows: **a module owns one plane**. The relay is its
own module because both golden-E2E defect classes landed in the seam where its
state lived in one file and the log mining that fed it lived in another. The
declaration table, the read rows and the error vocabulary were cut for the same
reason at one remove: a wire change, a row-shape change and an error code each
have one owner now.

### What a change costs (measured)

The repository total is one number; the number that decides how expensive a
change is, is the **static closure** of the files it touches — everything that
must be loaded to understand them. Both come from the context tracker
(`context-governor explain --file`), so they are recomputable rather than
remembered. The closure values below are historical measurements at the module
split, not a remeasurement of the current boundary fixes:

```bash
python3 <context-governor>/scripts/context_tracker.py --repo . explain --file src/session-read.ts
```

| Surface a change touches | Before the split | After | Δ |
| --- | --- | --- | --- |
| MCP result envelope | `src/mcp.ts` — 64.9K | `src/mcp-result.ts` — 1.2K | **−98%** |
| the error vocabulary | `src/goal-native.ts` — 4.9K | `src/errors.ts` — 0.4K | **−91%** |
| list/view row shape | `src/mcp.ts` — 64.9K | `src/session-read.ts` — 3.4K | **−95%** |
| one tool declaration / schema | `src/mcp.ts` — 64.9K | `src/tools.ts` — 67.7K | +4% |
| the server object | `src/mcp.ts` — 64.9K | `src/mcp.ts` — 67.9K | +5% |

(Before the split all four surfaces were the same file, `mcp.ts`, with a
64.9K-token closure; the rows above are what each surface costs to load now.)

Four of the six surfaces got 50–98% cheaper to load. The declaration table did
**not**, and saying otherwise would be this document lying again: a row needs the
facade's method signatures, so its closure still contains the facade graph. The
split bought *locality* there — one diffable declaration table, checked against
`test/integration/frozen-wire.mjs` — not context. The envelope got cheaper in two
passes: first it stopped importing `BridgeError` through the facade, then the
class itself moved to `errors.ts`, so a 700-token file no longer drags the goal
mapping either. The cost table below is a historical measurement at the module
split; 1.3.0 then removed the wait plane (`waits.ts`, `session-delta.ts`).

Two limits of these numbers, stated so nobody over-reads them: the closure counts
`import type` like any other import (a type-only edge is real context but not
runtime coupling), and 34 relative imports still resolve to nothing — every
`test/*` file importing `../../lib/<module>.js`, because `lib/` is a gitignored
build product and is not scanned. Closures for test files understate them.

## The four planes

### 1. Session plane (what the driver drives)

`create_session` → `ctx.agents.create` + `workspace.attachSession` + optional
title + optional first message. `send_message` maps its `mode` onto the host's
three inbox channels: `queue` → `agent.followup`, `steer` → `agent.steer`
(next step boundary, nothing aborted), `interrupt` →
`agent.cancel({kind:'user'},{keepInbox:true})` + followup (the host reclassifies
the waking input to next-turn and latches it until the aborted activity
converges). Never a new agent. `cancel_task` → `agent.cancel({kind:'user'})` on
a *live* session only.
Views (`get_task_status`, `get_result`, `list_sessions`) are
projections over `ctx.agents` + `ctx.sessionPersistence`: live sessions replay
in-memory events, cold sessions are inspected from the persisted log, and every
list is budgeted (`sessionMaxItems/Chars`, `resultMaxItems/Chars`). There is no
blocking verb and no bridge-side loop since 1.3.0: the caller polls
`dsh_get_task_status`, whose `next.recommendation` / `next.waiting_on` encode
the verdict — **a parked ask always wins** (see §3). An active, armed goal
reports `wait` even when the last turn has finished and the inbox is empty.

The default status path reads the last todo snapshot and reports the age
of the last event. For an open turn, `activity` pairs outstanding tools by
turn, step and call id. The elapsed time does not establish a stall. An
open turn takes precedence over a previous success. Unanswered requests
known only to the log, an idle queue, a disarmed goal or a non-success
outcome can require `review`. Polling does not change approval ownership or
workspace reservations. Dispatch rechecks live occupants before taking a lock.

The `requests`, `session`, `trace` and `events` projections share exclusive
sequence cursors. Each page accounts for omitted events by reason. Filters
after its last returned row are charged to the following page if more rows
exist. The event view indexes every retained sequence, including repeated
tool results. Injected content and lifecycle events carry metadata only.
Only user-authored messages and public assistant text enter dialogue views.
Tool arguments and results appear in trace and events. Text is capped per
row and at max(32,000, max_chars) UTF-16 units per page. Row offsets allow
exact continuation without adding markers to the text. `after_seq=-1`
includes sequence zero in forward walks. A direct `seq` lookup uses events.

`get_result(turn=N)` slices the native span before deriving its status and
evidence. The structured provenance identifies the selected turn and omits
goal ids. Without a turn, the latest-turn result and native goal projection
remain available. Result reads do not adopt a session for approval handling.
Unknown turns return `TURN_NOT_FOUND`. A newer start before a matching end
makes the older span `TURN_INCOMPLETE`.

`health(options=true)` queries the host preset registry and each model
provider on demand. Session creation validates explicit choices before
creating the agent. The provider and model are selected through
`agent.model.select` before the first followup.

### 2. Goal plane (a 1:1 map, no supervision vocabulary)

Every goal verb is a structural call into the host's `GoalService`
(`ctx.goals`) through `goal-native.ts`; the host owns the phase machine
(active/paused/blocked/complete), the revision CAS, the round budget and the
armed/disarmed edge. The bridge adds exactly three things: the wire shape, the
error vocabulary, and one ordering — **pause first accepts the native CAS and
disarms, then cancels and awaits quiescence** (`doPause`, reached through
`dsh_control_goal action=pause`). `dsh_control_goal action=start` reuses an
identical active objective on the same workspace, replace a completed one, and
refuse a foreign active goal (`GOAL_ALREADY_EXISTS`) or a workspace held by
another live mutable session (`WORKSPACE_LOCKED`, `workspace_lock_override`
takes over). The loop contract (`continuation_required`, `next_tool_call`) is
computed once in `mapGoalStartNative` and names `dsh_get_task_status` as the
next poll (no wait tool exists since 1.3.0).

### 3. Relay plane (`ask-relay.ts`) — the human in the loop

Three moves, one owner: 不归我 → `next()`; 宿主能答 → `next()`; otherwise **park
the raw ask** and show it in two lanes until the driver answers.

```ts
async decideApproval(request, next) {
  if (!host.isManaged(request.agent.id)) return next();      // not ours
  if (host.autoApproveEscalations()) return 'allowed-once';  // operator switch (off by default)
  if (host.hostCanAnswer()) { log; return next(); }          // host GUI/driver wins
  return parkApproval(request, commandForCall(log, request.callId)); // park
}
```

- **Two lanes, one identity.** The parked lane (`source: 'parked'`) is
  answerable; the session-log lane (`source: 'log'`) exists so an ask that
  outlived a restart is still visible, and it says so instead of offering an id
  that `dsh_answer_question` refuses. The two are deduped on the host call id,
  which modern hosts put on `request.wait.callId` and legacy hosts do not — so
  it is mined from the open `ask_user_question` call in the log.
- **Approvals** carry the tool identity, call id, reason, **mined command text**
  and `source: parked|log`; only parked IDs are bridge-answerable. Native audit
  IDs and bridge IDs are matched one-to-one by exact request identity, including
  absent call IDs and indistinguishable concurrent asks. Correlation is refreshed
  against the undecided log rather than pinning guessed UUIDs. Every decision
  is `allowed-once` or `rejected` — there is no approve-all.
- **Questions** are asked in batches: the wire exposes **one answerable id per
  question** (`question-<uuid8>`, or `... #<index>` inside a batch), each
  validated against its own options, and the host promise settles with every
  answer in the order it was asked. `remaining_questions` / `next_question_id`
  let a driver walk a batch.
- **`autoApproveEscalations`** (default off) is the one place the bridge grants
  instead of relaying: it answers `allowed-once` to the requested mode and sits
  deliberately in front of the host-client deferral, so "never ask" does not
  quietly stop working while the GUI is open. It cannot create an ask — a call
  that never requests a wider mode is refused inside the sandbox, with no
  request to relay. Visible as `dsh_health.capabilities.autoApproveEscalations`.
- **Fail-closed** on stop/abort/dispose: parked approvals settle `cancelled`,
  parked questions settle with the answers already given (`{answers: []}` if
  none), and the batch records are released.

### 4. Boundary plane

Workspace concurrency (`workspace-guard`: the lock, the per-workspace
operation queue that serializes bridge dispatches, and the mutation ledger),
the workspace registry lookup used by every entry point, and the request-id
maps plus in-flight request coalescing. Both request stores save payload
digests. The v1 JSON fingerprints are normalized in memory on load and
rewritten at the next successful save. A keyed operation reports the storage
of its receipt. A failed save leaves the operation accepted in memory. Stopping a session clears its goal, fails its parked
relays closed, then cancels and awaits quiescence (`whenIdle` covers
idle-status maintenance) — it never deletes files, worktrees, or artifacts:
logs and filename patterns cannot prove ownership, so temp cleanup stays
fail-closed until a trusted registration exists. A workspace lock is retained
while an armed goal exists (a completed turn does not relinquish it), and a
stale `expected_revision` never has side effects — the native CAS is committed
or rejected before any cancellation. Read-only hints are keyed to the exact
native goal ID, retained across that goal's pause/resume and invalidated on
completion, clear or external replacement. New mutable goals cannot inherit an
old audit's exemption, and a fresh audit gets a fresh session rather than
reclassifying completed mutable/unknown work.

### Result evidence boundary

The facade and schema share `result-scope.ts`: native `goal/change` create
records identify a generation even when clocks collide; missing boundaries
exclude history. Edits/pause/resume retain one generation's facts, while
completion cuts off subsequent unrelated work. No goal means latest-turn scope.
Evidence IDs and originating-step provenance use that same scoped snapshot;
they never borrow another session's workspace mutation. An active goal has no
finish timestamp. An ended goal uses its complete/block/pause checkpoint, not a
later edit's `updated_at`; without that checkpoint the finish time is unknown.

Tests select the latest started call (unfinished means unknown), and every
success projection uses `toolResultOutcome` over all blocks and the full exit
marker. Remote verification requires post-settlement reads, matching effective
workdir and explicit endpoint context: a Git alias needs fresh matching push
and fetch URL observations, and observed/pending configuration changes revoke
its candidate even after partial failure; npm needs a known publish registry
and an explicit matching registry on read-back. Pack artifacts come only from
authoritative filename/JSON output; member inventories supply no tarball names,
sizes or hashes. Pending remote-call checks use a completed-call Set rather
than a quadratic search through the goal's tool history.

## State ownership

| State | Owner | Lifetime | Persisted |
| --- | --- | --- | --- |
| managed session ids | `bridge` | process | no |
| goal request ids | `bridge.goalRequests` + `goal-requests.json` | 256 rows | when saved |
| message request ids | `bridge.messageReceipts` + `message-receipts.json` | 256 rows, disk also capped at 64 KiB | when saved |
| in-flight request reservations | `RequestFlights` (per verb plane) | process, per in-flight call | no |
| read-only goal classification (session → goal ID) | `bridge.readOnlySessions` | process, exact goal generation | no |
| parked approvals / questions / batches | `ask-relay` | until answered, aborted, or disposed | no |
| workspace lock + mutation ledger | `workspace-guard` | until released or reclaimed / capped | no |
| session truth (events, headers, titles) | **the host** | the host's | host JSONL |

Bridge logs also live under `DSH_HOME`.

## Host seams and what happens without them

The current tested baseline is **DSH 0.3.0-rc.4**, upgraded from **0.3.0-rc.2**
(0.3.0-rc.2 stays the `engines.dsh` floor — the running host), with **cordis
4.2.1** and **schemastery 3.20.1**. Compatibility
is declared once in `engines.dsh` (`^0.3.0-rc.2`); DSH ignores `@deepseek-ai/dsh-*`
peers when that field is present. Host seams since 0.3: `ctx.sessions` comes from
`dsh-session-store`, which injects `ctx.sessionData`; the new native-tool door
reads `ctx.tools.getAll(agent)` (the session's own root, never the unscoped
registry) and runs through `ctx.tools.execute()`.
Agent composition uses the host's single-argument
`installModelSelection(agent)` API. The `AgentOptions` passed to agent creation
provide dynamic getters for `provider`, `model`, and `reasoningEffort`, so
selection is read when needed rather than captured once during composition.

| Seam | Used for | Missing ⇒ |
| --- | --- | --- |
| `ctx.agents` / `ctx.sessions` | every session operation | plugin cannot start (declared in `inject`) |
| `ctx.sessionPersistence` | cold reads, `list_sessions` | `SESSION_NOT_FOUND` for cold ids (`inject`) |
| `ctx.sessionTitle` | titles | optional: sessions are untitled |
| `ctx.workspaceRegistry` | every workspace lookup | `WORKSPACE_REGISTRY_UNAVAILABLE` |
| `ctx.goals` | the goal verbs | `GOAL_UNAVAILABLE` |
| `ctx.agentPresets` / `ctx.agentDefaultModel` | agent composition | optional: host defaults |
| `ctx.userQuestions` | question relay | the waterfall is never claimed; questions flow to whoever provides it |
| `ctx.get('typertGateway')` | "can the host answer?" (`hasLiveClient()`) | read as *no client*: the bridge parks (or, with the switch, grants) |
| `ctx.get('webRuntime')` | the `webSurface` health flag: is a `dsh-web-app` browser surface mounted? | reported `false` |
| `ctx.get('sessionProjectionCache')` | zero-I/O titles for cold rows (asks for the `title` key only) | titles resolved from the log instead |

## Error vocabulary (stable codes on the wire)

Owned by `errors.ts` — one class, no imports — and raised by every plane.
Session/input: `SESSION_READ_FAILED`, `SESSION_PARTIAL`, `EVENT_NOT_FOUND`,
`TURN_NOT_FOUND`, `TURN_INCOMPLETE`, `INVALID_ARGUMENT`, `SESSION_NOT_FOUND`, `SESSION_NOT_LIVE`, `SESSION_REQUIRED`,
`SESSION_CREATE_FAILED`, `EMPTY_MESSAGE`, `NO_RESULT_YET`,
`WORKSPACE_NOT_FOUND`, `WORKSPACE_REGISTRY_UNAVAILABLE`, `WORKSPACE_MISMATCH`,
`WORKSPACE_AMBIGUOUS`, `WORKSPACE_NOT_ALLOWED`, `TOOL_RESULT_MISSING`,
`TOOLS_UNAVAILABLE`, `TOOL_EXECUTION_FAILED`, `IDEMPOTENCY_CONFLICT`,
`REQUEST_NOT_FOUND`, `REQUEST_ID_CONFLICT`, `REQUEST_ID_STALE`,
`INTERNAL` (anything unexpected; adds a stack when
`DSH_DOT_MCP_DEBUG=1`).

Goals: `EMPTY_GOAL`, `GOAL_NOT_FOUND`, `GOAL_ALREADY_EXISTS`, `GOAL_INVALID`,
`GOAL_INVALID_TRANSITION`, `GOAL_UNAVAILABLE`, `GOAL_HOST_ERROR`,
`REVISION_CONFLICT`, `WORKSPACE_LOCKED` (details carry
`status: 'waiting_for_workspace_lock'` plus the holder).

Approvals/questions: `APPROVAL_NOT_FOUND`, `APPROVAL_SESSION_MISMATCH`,
`QUESTION_NOT_FOUND`, `INVALID_ANSWER`.

Codes are asserted by name in the unit and real-boundary lanes; they are part
of the wire contract, not prose.

## Wire contract (13 core, 15 full, optional registration)

Sessions (4): `create_session, list_sessions, send_message, cancel_task`.
Goals (1): `control_goal` (`action=start|revise|pause|resume|stop`). Read
projections (2): `get_task_status, get_result`. Answers (2): `approve,
answer_question`. Native tools (2): `tools, tool_call`. Meta (2): `health,
list_workspaces`.

1.2.0 deleted five repeated doors (four goal aliases + `get_session`); 1.3.0
deleted the two wait doors (`wait_goal`, `wait_until_action_required`) — the
caller polls `dsh_get_task_status` itself and reads `next.recommendation`.
1.4.0 folded the three goal doors into one `dsh_control_goal`
(`action=start|revise|pause|resume|stop`; start needs workspace+goal, the
others session_id). The wire is 15 names: 13 on `core` (the default) plus two
`full`-only diagnostics (`message_status`, `credential_status`). Renaming any
of them breaks the deployed ChatGPT actions config. The literal list lives in
exactly one place — `test/integration/frozen-wire.mjs` — and both real-boundary
lanes assert set-equality against it (never against `src/`, which could drift
with the code under test). A deployment serves 13 on `core` or all 15 on
`full`; an action config naming anything outside the served set fails at call
time with `not found`.

When the operator configures `workspaceRoots`, either surface gains one
idempotent additive operation, `dsh_add_workspace`. The registry reuses
canonical paths. A symlink outside the allowed roots is rejected with
`WORKSPACE_NOT_ALLOWED`. Ambiguous workspace titles yield
`WORKSPACE_AMBIGUOUS` with the matching ids. The health report lists enabled
names in registration order, checked against `tools/list` by the live probe.

## Verification

On 2026-11-06, the DSH 0.2.2-rc.1 baseline passed 329/329 unit tests,
server/client typechecking, the packed-release lane (2/2; 73 files), and the
checkout live lane (1/1; core listing, health, and missing-session error). No production
GUI was restarted. Real-provider Golden was not rerun for this baseline.
The table below retains older measurements for historical context; they are
not additional evidence for the new baseline.

| Tier | Command | Proves | Last measured |
| --- | --- | --- | --- |
| Unit | `npm test` | 294 tests over synthetic contexts and isolated host-service fixtures | 294/294 |
| Release | `npm run test:release` | packs this tree, installs the tarball + official `dsh@0.3.0-rc.4` into a throwaway dir, asserts one compiled artifact per source module (no `lib/` ghosts), runs the two real-boundary lanes there | 2/2, 68 files |
| Live | `BRIDGE_DSH_DIR=… npm run test:live` | boots a real harness checkout in a throwaway profile on a probed free port (never the shipped 3456) and asserts the served vocabulary | 1/1, 15 tools |
| Golden | `npm run test:golden` | drives a RUNNING instance over MCP: real model turns, both relays, the goal lifecycle, the fail-closed edges — and fails if any frozen tool was never invoked | 87 pass · 0 fail · 0 skip (22/22 happy); 70 · 0 · 1 with `autoApproveEscalations` on |

The golden lane's coverage ledger is what keeps "all 22 tools are covered" a
checked property; the SKIP path (an instance whose preset never asks) is
reported per tool rather than hidden.

## Deliberately absent (do not reintroduce)

- **Secret redaction** — the wire is verbatim; secrets are the caller's
  responsibility.
- **An approval policy matrix** — hook/GUI/driver layers already decide; a
  bridge-side classifier was a parallel protocol. The relay has exactly one
  grant switch, and it is the operator's.
- **Skip-answering and drift annotation** — the last two bridge-side judgements
  that rode the approval seam.
- **An execution-idempotency ledger** — `dsh_get_result` evidence ids are
  derived per read (`exec-<sessionId>:<callId>`).
- **A workspace baseline pipeline** — five git calls whose product was
  write-only.
- **The bridge's own goal protocol** — constraint matrix, revision cards,
  preflight, reconcile loop; all replaced by the native map.
- **Wait tools** — `wait_goal` / `wait_until_action_required` (and the poll
  cursors + progress deltas behind them) were deleted in 1.3.0: the caller
  waits, polling `dsh_get_task_status`.

## What the adversarial pass taught this document

An earlier revision asserted a per-session tmp dir that no longer existed,
`pending.approvals[]` as the wire path for a parked approval (actual:
`waiting.approvals[]`), `unavailable` as a bridge emission (it is not), and a
baseline captured at adopt time (there is no baseline at all). Two later
golden-E2E passes found defects that only the real wire could show — one ask
reported twice under two id spaces, and a two-question ask answered by halves.
Read `src/`; keep this page honest or delete the claim.