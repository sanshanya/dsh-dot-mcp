# Changelog

## 1.5.1 — 2026-12-23

- Kept the 13 core and 15 full tool names. Their definitions use 8,343 and
  9,362 characters. Unknown parameters and unused goal options now fail.
- Added event indexing, filter counts, page limit reasons and resumable
  text chunks. Use row offsets for long text and page cursors for more events.
  Status reports time since the last event and outstanding tool calls.
- Kept status reads observational. Idle queues, log-only asks, failed turns
  and paused goals can now request review. Open turns no longer inherit a
  prior completion. Reused call ids are paired within their original steps.
- Fixed pagination at 100 sessions and reported missing filter metadata,
  unavailable presets, partial setup, missing native results, read failures
  and result projection errors. Payload size checks include final markers.
- Stored message and goal fingerprints as SHA-256 digests. Load legacy
  records without dispatching again and upgrade on the next successful
  save. Keyed calls report whether a receipt survives a restart.

## 1.5.0 — 2026-12-23

- Kept the 13 core tool names and reduced their combined definitions from
  10,007 to 8,393 characters. Health lists the active names. The probe checks
  them against the MCP catalog.
- Added paged user requests, dialogue and tool traces to task status. Explicit
  turn results isolate historical status, errors, paths and evidence. Reads
  leave approval ownership alone. Armed goals between turns now advise waiting.
- Added preset and model selection at session creation, an opt-in catalog on
  health, and names-only or single-schema discovery on native tools.
- Added optional workspace registration under configured roots. Duplicate
  titles require a workspace id or path. Registration defaults to disabled.
- Fixed the token estimate unit in the surface measurement script.

## 1.4.0 — 2026-12-23

### Merged the three goal doors into `dsh_control_goal`

- `dsh_start_goal`, `dsh_update_goal`, `dsh_stop_goal` → one door with a
  required `action`: `start | revise | pause | resume | stop`.
  - `start` → startGoal (needs `workspace` + `goal`; optional `session_id`
    continues that session, plus `plan`, `max_goal_rounds`,
    `expected_revision`, `request_id`, `workspace_lock_override`, `read_only`)
  - `revise` / `pause` / `resume` → updateGoal (need `session_id`; revise
    takes the replacement `goal` / `max_goal_rounds`, all three accept
    `expected_revision`, `request_id`)
  - `stop` → stopGoal (needs `session_id`; idempotent, fails closed parked asks)
  - action-specific requirements are checked in the handler: a missing
    `workspace`/`goal` (start) or `session_id` (others) is `INVALID_ARGUMENT`
    and never reaches the bridge.
- Annotation: the merged door is `ADD` (`destructiveHint:false`), replacing
  ADD+ADD+STOP. `stop` no longer advertises `idempotentHint` (start is not
  idempotent) — the one remaining idempotent stop hint is `dsh_cancel_task`.
- Surface: 15 → **13** core; full 17 → 15. core 11,459 → **10,007** chars
  (≈2.8k tokens); full 12,529 → **11,077** (≈3.1k). `dsh_control_goal` is the
  widest tool at 1,389 of the 1,400 per-tool cap (descriptions trimmed to fit).
- Budget fixture: `core.tools` 13 / `maxTotal` 10,250; `full.tools` 15 /
  `maxTotal` 11,350.
- Synced: frozen wire 17 → 15; annotation lists; README/ARCHITECTURE wire
  contract (Goals (1) `control_goal`); `dsh_cancel_task` description and the
  bridge error messages now name `dsh_control_goal`; golden-e2e calls the
  merged door (`action:'start'` added, stop via `action:'stop'`); 298 → **299**
  tests (a dispatch/validation test for the five actions and two missing-arg
  refusals).
- Breaking for a client that still calls the three old names (`not found`).

## 1.3.0 — 2026-12-23

Tool-surface diet, part two: 19 → **17** doors. The two wait doors are gone —
a wait tool is a convenience loop over status reads, and the caller can do that
polling itself.

### Removed — the two wait doors
- `dsh_wait_goal` and `dsh_wait_until_action_required`: every field they returned
  is already in `dsh_get_task_status` (`status`, `waiting`, `goal.phase`,
  `next.recommendation: wait | approve | answer | send_message | done`,
  `next.waiting_on: ... | approval | question | agent | goal_round`). Polling
  that door replaces both, with no lost capability.
- Deleted with them: `src/waits.ts` (173 lines) and `src/session-delta.ts` (209
  lines), the `WaitHost` seam, the per-session poll cursors, `progress_delta`,
  `since_seq`, `heartbeat_at`, `goal_outcome`, and `nativeWait` in
  `goal-native.ts`; `bridge.ts` loses its two wait methods, the clock hooks and
  the wait-plane field.
- `mapGoalStartNative`'s `next_tool_call` now points at `{ tool:
  'dsh_get_task_status', arguments: { session_id } }` (was `dsh_wait_goal`);
  `continuation_required` still says an armed goal is driving rounds.
- Descriptions: `get_task_status` says `next.recommendation`; `start_goal` /
  `update_goal` say to poll status instead of naming a wait door.
- Surface: 19 → 17 = **15 core** (both waits were core) + 2 full-only
  diagnostics. `core` payload 13,074 → **11,459** chars (≈3.2k tokens),
  `full` 14,144 → **12,529** (≈3.5k); budget fixture `core.tools` 15 /
  `maxTotal` 11,700, `full.tools` 17 / `maxTotal` 12,800.
- Annotations: 8 readers (was 10), 5 additive writes, 2 idempotent stops, 2
  all-default doors.
- Tests: the wait-specific suites and cursor/delta assertions are deleted with
  the machinery; 317 → **298** (all green). `scripts/golden-e2e.mjs` polls
  `dsh_get_task_status` (`settle`) instead of the wait doors.
- Docs: README (15 served / 17 available), ARCHITECTURE (wire contract 17,
  module table and state table without wait/cursors), frozen wire 19 → 17.

## 1.2.0 — 2026-12-23

Tool-surface diet: 24 → **19** doors. Five of the seven `full`-only doors were
second doors onto verbs `core` already owns; they are gone, not hidden behind a
new alias.

### Removed — the five repeated doors
- `dsh_create_goal`, `dsh_revise_goal`, `dsh_pause_goal`, `dsh_resume_goal`:
  exact aliases. `createGoal()` was literally `return this.startGoal(input)`;
  revise/pause/resume were `dsh_update_goal action=revise|pause|resume`.
- `dsh_get_session`: superseded by `dsh_get_task_status detail=session` — its
  own description already told you to prefer that.
- All five lived on the opt-in `full` surface only. `core` keeps its 17 doors
  untouched; `full` is now 19 = 17 core + the two diagnostics
  (`dsh_message_status`, `dsh_credential_status`).
- `full` payload: 17,563 → **14,144** chars (≈4.9k → ≈3.9k tokens); the five
  removed doors were 3,419 chars — 76% of the old full-only payload. `core`
  stays 13,074.
- `TOOL_REPLACEMENTS` drops to its one real entry (`dsh_message_status →
  dsh_send_message`); no replacement rows for names that no longer exist.
- **Breaking for a `surface: full` deployment calling an old alias**: now
  `-32602 not found`. Use `dsh_start_goal` / `dsh_update_goal action=…` /
  `dsh_get_task_status detail=session`.

### Synced
- Frozen wire 24 → 19 (core list unchanged); annotation contract: 10 readers
  (was 11), 5 additive writes (was 9); surface budget fixture `full.tools` 19,
  `maxTotal` 14,400; README/ARCHITECTURE counts and lists.
- `scripts/golden-e2e.mjs` translated to the core doors (`detail=session`,
  `dsh_update_goal action=revise|pause|resume`, `dsh_start_goal`).
- Unit tests unchanged at 317.

## 1.1.0 — 2026-12-23

A full-dependency refresh, per-tool permission hints, and a pass that deletes what
nobody calls and folds the 24-door declaration boilerplate into one helper.

### Updated — everything that has a newer release
- `@deepseek-ai/dsh-*` dev baseline `0.3.0-rc.2` → **`0.3.0-rc.4`** (npm latest);
  `engines.dsh` stays `^0.3.0-rc.2` because the running host is rc.2. The floor
  may be older than the tested baseline but never newer — the manifest test now
  parses both versions and asserts one 0.3.0 line, floor ≤ baseline.
- TypeScript `5.9` → **`7.1.2`**; `@modelcontextprotocol/sdk` `1.30` → **`1.32.3`**;
  `zod` `4.4` → **`4.6.7`**; `@types/node` → `24.19.5`; schemastery `~3.20.0` →
  `~3.20.1`; esbuild `0.28.2`.
- `tsc --noEmit` clean on TS 7 and rc.4 with no source change; the release lane
  boots rc.4: `PACKED_RELEASE_OK dsh-dot-mcp@1.1.0: 73 files; DSH 0.3.0-rc.4`.

### Added — MCP tool annotations (all 24 doors)
- Clients now get the hints they use to decide whether a call needs a human.
  Only flags that DIFFER from the MCP spec defaults are sent
  (defaults: readOnly=false, destructive=true, idempotent=false, openWorld=true):
  - 11 readers (`dsh_health`, the lists, the result/status reads, `dsh_tools`,
    the two waits, `dsh_credential_status`) → `readOnlyHint: true`,
    `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`.
  - 9 additive writes (`dsh_send_message`, the session/goal starters, goal
    updates, answers) → `destructiveHint: false` only.
  - 2 idempotent stops (`dsh_cancel_task`, `dsh_stop_goal`) → `idempotentHint: true`.
  - `dsh_approve` and `dsh_tool_call` → no annotations object: all defaults
    already say "destructive, open world, not idempotent".
- Hints, never permissions: the host's own approval service is still the gate.
- A contract test pins the per-tool classification through the real server.
- Budget re-frozen: core `11,966` → `13,074`, full `15,983` → `17,563` chars.
  The added `~1.1 kB` is machine-readable metadata (the 24-tool annotations
  object is ~2.5 kB when every flag is spelled out); model-facing prose is
  unchanged at `4,265` chars. The 0.8.0 shrink claim goes 35% → 30% (33.7%).

### Removed — code that nothing in the product calls
- **`src/temp-resources.ts`** (132 lines) and its two test files (492 lines):
  a fail-closed cleanup seam added in the initial commit that no tool, no bridge
  verb and no other module ever imported. No shipped capability lost.
- **`SURFACES`**, **`parseWorktreeAddPath`**, **`parseMkdirPaths`** and their
  private helpers (`tokenize`, `WORKTREE_VALUE_OPTS`): exports with zero
  references anywhere in `src/`, `test/` or `scripts/` (−39 lines in
  `session-facts.ts`).
- Dead architecture-diagram entries for the removed module.

### Changed — smaller surface, same wire
- **`src/tools.ts` 501 → 342 lines (−32%)**: the 24 `server.registerTool(…)`
  blocks (plus 7 `if (on(...))` wrappers) became 24 one-line `door(...)` calls
  into ONE generic registrator that owns the surface gate, the annotations and
  the error envelope. Handler `args` types are now inferred from the zod schema
  — the hand-written `args: { limit?: number; … }` literal on every row is gone.
  The regenerated tool definitions were diffed against a pre-refactor snapshot
  of all 24: title, description, schema and annotations are byte-identical.
- Measure: `src` 7,848 → **7,517** lines (−4.2%); `test` + `scripts` unchanged
  except the dead-module tests (7,346 → 6,900, −6.1%). Total repo code
  16,510 → **15,733** (−4.7%).
- Unit tests 334 → **317** (17 lost with the dead module's test files, +1 new
  annotation-contract test).

## 1.0.0 — 2026-12-23

The leap from DSH 0.2.1 to **0.3.0-rc.2**, in one release: new host architecture,
a single compatibility declaration, and the native-tool door the open-source
edition already shipped.

### Added — native DSH tools
- **`dsh_tools`** lists the tools this session's agent can call right now.
  DSH 0.3 replaced the unscoped `resolve()/schemas()` pair with
  `ctx.tools.getAll(scope)`: a preset, an execution host or a per-agent root can
  show a different set than the global registry, so the bridge always passes the
  session's live Agent. Reading the unscoped registry would advertise tools this
  session cannot call.
- **`dsh_tool_call`** runs one through `ctx.tools.execute()` — the host's own
  executor, so pre-execute policy, approvals, guards and output validation still
  apply unchanged. A denial is returned as an ordinary tool failure
  (`is_error: true`), not a bridge exception. A parked approval is answered with
  `dsh_approve`, as for any other write door.
- `core` 15 → 17 doors, `full` 22 → 24. Budget re-frozen at 11,966 / 15,983
  chars; the shift from 0.8.0 is 39.3% (was 45.6% at 15 doors) — capability
  grew, prose did not. Largest tool 1,267 chars, longest description 253.

### Changed — host baseline
- Every `@deepseek-ai/dsh-*` dev baseline `0.2.2-rc.1` → `0.3.0-rc.2`;
  cordis `4.1.0` → `4.2.1`; schemastery `~3.19.0` → `~3.20.0`; node `>=24.22.3`.
- Compatibility is declared once, in **`engines.dsh: "^0.3.0-rc.2"`**. With that
  field present DSH ignores every `@deepseek-ai/dsh-*` peerDependency; the old
  peer ranges also made every npm install fail (npm's semver refuses to match
  prerelease `0.3.0-rc.2` against `>=0.2.2-rc.1 <0.4.0-0`). The only peer left
  is cordis.
- Source changes for 0.3: none of the bridge's own API calls moved — the
  compiler was clean. What moved was the test scaffold, which mounts the real
  host stack: `@deepseek-ai/dsh-session` is no longer a plugin (it exports types
  and `SessionId`), `ctx.sessions` comes from **`dsh-session-store`**, and that
  store injects **`ctx.sessionData`** — so the lane now mounts
  `dsh-session-data-persisted` and the session store, the same shape the profile
  loads.

### Fixed (found by the upgrade)
- Approval tests (7) went red: `dsh-user-approval` requires `sessionProjections`,
  which since 0.2.3-alpha.3 injects `sessionData` — the registry no longer holds
  the state map itself. The lane now installs the real chain.
- The model-switch-notice contract test crashed inside the **host's own**
  `installModelSelection` (`"form" in message.source` on `undefined`): 0.3
  requires every message to carry a producer source. Fixture fixed.
- The release lane's integrated install now passes the tested host packages
  explicitly: in 0.3 they are profile-bundle rows, not transitive dependencies of
  the `dsh` CLI. It also boots the exact dev baseline (the peer is a range).
- The pin test asserts the new contract: one exact dev baseline, `engines.dsh`
  anchored on it, no DSH peers, cordis peer range admitting the dev pin.

### Verified
- `tsc --noEmit` clean on 0.3.0-rc.2 without touching bridge code.
- **334 unit tests** green (+5 for the native-tool door: agent-scoped listing,
  cold/absent session refusal, missing-tool-service code, execute() call shape,
  denial and batch-failure handling).
- Release lane green: `PACKED_RELEASE_OK dsh-dot-mcp@1.0.0: 73 files; DSH
  0.3.0-rc.2` — the real-host lane (explicit setup, V3 read, cold resume,
  question/approval, teardown) and the CLI lane, which asserts the exact served
  `core` vocabulary.

## 0.9.3 — 2026-11-02

Host baseline moved to DSH **0.2.1-rc.5**. The 0.9.2 tarball was refused by the
rc.5 runtime (`skipping profile bundle "dsh-dot-mcp": incompatible ...`) purely
because of the exact pins — the code was already source-compatible, which the
release lane now proves by booting rc.5 for real.

### Changed
- Every `@deepseek-ai/dsh-*` pin (peer + dev, 18 entries) moves `0.2.1-rc.2` →
  `0.2.1-rc.5`. Cordis `4.0.5` and schemastery `~3.18.5` are unchanged upstream.
- The pin test no longer hardcodes a version. It asserts the invariant that
  actually matters — **one baseline across every section, an exact version, never
  a range**, plus `dependencies` never shadowing the host. A literal there means
  every host bump edits a test, and the realistic failure is a *half* bump, which
  resolves to a tree that cannot install:
  `ERESOLVE: peer @deepseek-ai/dsh-llm@rc.5 from dsh-agent@rc.5 / found dsh-agent@rc.2`.

### Fixed
- **`build:server` no longer writes a build stamp.** 0.9.2 moved the stamp to the
  end of `npm run build` but left the intermediate one in place, so
  `build:server` alone still produced a stamp describing 32 files — a tree in which
  `lib/client.js` had just been deleted and never rebuilt. A stamp now exists only
  for a complete build, so `stamp_matches` can only ever be evidence about a real
  artifact.

### Verified
- `tsc --noEmit` clean on rc.5 with no source changes (the API surface we use did
  not move between rc.2 and rc.5).
- 328 unit tests green; release lane green — `PACKED_RELEASE_OK dsh-dot-mcp@0.9.3:
  73 files; DSH 0.2.1-rc.5`, including the real-host lane (explicit setup, V3 read,
  cold resume, question/approval, teardown) and the CLI lane.

## 0.9.2 — 2026-10-27

One artifact, one identity, one algorithm — plus a probe whose verdict is an
assertion rather than a self-report.

### Fixed
- **`dsh_health.bridge.artifact_sha256` described the disk, not the running code.**
  It was a `readFileSync` of `lib/buildmeta.json` on every call, so re-running the
  stamp script alone — no rebuild, no restart — changed what a live process claimed
  to be (`5e2f…` → `b854…`, same pid). It is now captured once at module load and
  never re-read. **This changes the field's meaning on a 0.8-era wire field**: it now
  identifies the code the process loaded. A client that used it to check "did my
  build land" gets the right answer for the first time.
- **The stamp never covered the shipped artifact.** `npm run build` stamped inside
  `build:server`, before esbuild wrote `lib/client.js` — so the hash described a
  tree that never existed on disk, and the browser bundle was covered by nothing.
  The stamp now runs last and includes it.
- **Three incompatible 16-hex hashes existed for the same bytes** (stamp-with-bundle,
  stamp-without-bundle, and a proposed third scheme). `scripts/write-buildmeta.mjs`
  and the runtime now both call `fingerprint()` from `src/code-identity.ts`; a unit
  test asserts `buildmeta.artifact_sha256 === fingerprint(lib).sha256` so they cannot
  drift apart again.

### Added
- **`dsh_health.code.state`** — `current | stale | unknown`, comparing a content
  snapshot of `lib/**/*.js` (taken at load) against the tree now. `unknown` on every
  failure path; it is never derived from the stamp. `/status` additionally carries
  the evidence (`changed[]`, `changed_total`, `files`, `snapshot_at`, `stamp_matches`),
  never the MCP tool: a remote model cannot act on a file list.
- **`node scripts/probe-wire.mjs`** (`npm run probe`) — read-only, three round trips,
  prints one invariant identity line, then volatile facts, then failures. `--expect-sha`
  turns it into an assertion against the build you published, which is the only
  evidence a self-reported verdict cannot fake: a clean install of an old tarball
  also reports `current`.

### Verified
- 328 unit tests green (10 new for the identity: mtime-independence, byte-boundary
  collisions, add/remove, stamp-proofness, bundle coverage, `unknown` discipline, and
  the stamp/runtime equality contract).
- `npm run probe -- --expect-sha <built sha>` against a live 0.9.1 instance: the
  identity check passed **falsely** (0.9.1 read the stamp per call, so it reported
  whatever had just been built) while `code.state` was absent — a live demonstration
  of both defects, on the wire, before the fix.

## 0.9.1 — 2026-10-27

Four defects found by driving the wire from a real client. None of them changed a
tool name; all of them made a promise the response did not keep.

### Fixed
- **`total_max_chars` measured the wrong string.** The budget was enforced against
  the compact JSON while the client receives the pretty-printed block, which is
  ~40% larger — so a 1,000-char ceiling could ship 1,884 chars, and for a
  `detail=summary` view every rung of the ladder was a no-op, so 500 and 1,000
  produced byte-identical responses. The ladder now measures the served text,
  gained rungs that actually bite (3 tool calls → 0, text → 0, files → 0, drop
  `last_failure`) and reports `truncated.served_chars` / `budget_chars` /
  `over_budget` when the irreducible skeleton alone exceeds the ceiling, instead
  of silently overshooting.
- **`omitted_counts` and `truncated.tool_calls` disagreed.** 38 dropped tool calls
  were reported as `tool_calls: false` because the flag compared the already-capped
  list against itself. Both fields now derive from the real turn total, and the
  total-budget pass recomputes both from its own output — one裁剪 produces both,
  so either can be trusted.
- **A failure had one representation, not two.** Errors returned only a text block;
  a client branching on `structuredContent` got whatever its connector synthesized,
  which is how `WORKSPACE_NOT_FOUND` in the body sat next to `INVALID_ARGUMENT` in
  the structured field. Both now come from a single object, and carry
  `error.retryable` so "try again" and "fix the input" are distinguishable without
  the caller keeping a table of our codes.
- **`INTERNAL` was retryable in one place and not in another** — the fallback branch
  hardcoded `false` while the code table listed it. It is now non-retryable
  everywhere (an unexpected fault is not fixed by asking again).
- The `WORKSPACE_NOT_FOUND` message no longer explains how to *create* a session
  when the failure came from a *lookup*.

### Added
- **`dsh_get_task_status.next`** — `{actionable, waiting_on, recommendation, reason}`.
  A snapshot like `status=queued` + idle agent + pending next-step meant three
  different things depending on whether a goal was armed: a driver is about to run,
  nothing will ever consume it, or the task already ended. `next` names the blocker
  and the move, without collapsing the field set into one label.
- **`dsh_list_sessions` returns `{sessions, page}`** with `has_more`, `next_offset`,
  `sort`, so "is there another page?" no longer costs an empty probe request. Rows
  excluded by `updated_after` (unknown `updated_at`) are called out in `page.note`.

### Verification
- 318 unit tests green (6 new: budget ceiling honoured or overshoot declared,
  counts/flags agreement, page metadata, single-object errors, retryability, and
  the `next` verdict for queued-but-idle / parked-approval / finished).

## 0.9.0 — 2026-10-27

Tool-surface release: the bridge serves **one door per intent** by default and costs
**45.9% less context per request**. Targets DSH `0.2.1-rc.2` (Cordis 4.0.5).

### Added
- **`surface` config** (`core` default | `full`), volatile and switchable from the
  settings panel. This is a *permission* surface: the MCP SDK filters `tools/list`
  by `tool.enabled` and answers `-32602 not found` for anything outside it, so a
  name the surface does not carry cannot be called at all.
- **`dsh_health.surface`**: `{tier, tool_count, tools_sha256, replacements}` — the
  served vocabulary is self-describing, and the hash lets a client detect a stale
  cached list without diffing names or trusting a hand-maintained version integer.
- **`dsh_get_task_status(detail='status'|'session')`**: `session` adds title,
  workspace, created_at, agent and bounded messages (`max_items`/`max_chars`).
  Default `status` is byte-for-byte the previous projection, so polling cost did
  not move.
- **`scripts/surface-cost.mjs`**: the ruler every budget claim is reproducible
  with (`--surface core|full --mode static|served --json`).

### Changed
- **Default surface is `core` (15 tools)**. The 7 full-only doors — four goal
  aliases (`create`/`revise`/`pause`/`resume_goal`), `dsh_get_session`,
  `dsh_message_status`, `dsh_credential_status` — require `surface: 'full'`.
  `dsh_health.surface.replacements` maps each to the core door that owns the verb.
- **Tool descriptions compressed** (a description is a tool-selection hint, not
  documentation): core `tools/list` 19,725 → **10,678 chars** (≈5.5k → ≈3.0k
  tokens), full → 14,695. No parameter was removed; the schema is unchanged.
- `dsh_wait_until_action_required` description now states what the loop actually
  does (returns when the session leaves `running`/`queued`, which includes an idle
  finish) instead of claiming it only returns on approval/question/error/terminal.
- Text that pointed at soon-hidden doors was rewritten: the `start_goal` revision
  hint no longer names `dsh_revise_goal`, and the `GOAL_ALREADY_EXISTS` error no
  longer suggests it either.

### Fixed
- **`dsh_update_goal(action='pause')` now returns `checkpoint_revision`**, matching
  `dsh_pause_goal`. The value was always present as `goal.revision`; the two doors
  now speak the same key.
- Stale "21 tools" claims removed from `ARCHITECTURE.md`, `src/tools.ts` and
  `test/live/boot-smoke.test.mjs` (the wire has served 22 since 0.7.0).
- The duplicated frozen-name literal in `test/unit/plugin-lifecycle.test.mjs` was
  removed; `test/integration/frozen-wire.mjs` is the single literal owner again.

### Verification
- Unit suite 312 tests, all green — including the new budget ratchet (core ≤11,000,
  full ≤15,500, per-tool ≤1,400, description ≤260) and the "no core-visible text
  names a door that core does not serve" scan.
- `dsh-cli` and `boot-smoke` lanes assert the served `core` set end to end; the
  golden lane drives all 22 doors and now refuses to run against a `core` instance
  instead of reporting a fake product failure.

## 0.8.0 — 2026-10-21

Supervisor-grade release: a supervising client can now know **what happened, when it
was observed, and within what budget** — without trusting a natural-language summary.
Targets DSH `0.2.1-rc.2` (Cordis 4.0.5).

### Added
- **Session/result snapshot markers**: `dsh_get_session`, `dsh_get_result` and
  `dsh_get_task_status` all carry `snapshot{observed_at,last_event_seq}` so parallel
  reads from one moment can be paired.
- **Total-payload budget**: `dsh_get_result(total_max_chars=…)` bounds the WHOLE
  serialized response via a deterministic ladder (drop `result_schema` → stub
  tool-call arguments → shrink `changed_files` → re-truncate text), flagged by
  `truncated.total`. Per-field budgets (`max_chars`, `detail=summary|standard|full`,
  `omitted_counts`) are unchanged.
- **`GET /status`** on the HTTP listener: health payload + `state: running|disabled`;
  readable by loopback browser pages (Origin-scoped), refused to foreign origins.
- **`enabled` volatile config + gate**: suspending from the DSH settings panel
  refuses all MCP traffic with 503 `bridge-disabled` while the listener and
  `/status` stay up, so the panel can always resume the service.
- **GUI settings tab**（`settings.plugins.tab`）: modern status card (state, endpoint,
  sessions, uptime, versions, PID) polled from `/status`, with 重启/停止/恢复
  service controls over `enabled`, plus cards for the volatile budgets/switches.
- Message delivery receipts (`dsh_send_message request_id` → `dsh_message_status`
  lookup; `IDEMPOTENCY_CONFLICT` on conflicting replays; 256-row home-persisted window).
- Goal-native wait plane (`dsh_wait_goal`, `dsh_wait_until_action_required`) with
  cursor expiry markers; long polls instead of status polling.
- `dsh_list_sessions` filters: `query`, `title_exact`, `state`, `updated_after`
  (unknown `updated_at` never counts as "recent").

### Changed
- HTTP transport is **stateless** (0.8.0): per-request transport + McpServer, no
  MCP session ids, no idle sweeps.
- Bridge health carries instance/build metadata (`instance_id`, `started_at`,
  `build_time`, `artifact_sha256`); `dsh.version=unknown` always carries a reason.
- `completed` semantics documented as **last-turn terminal state only**;
  `execution_origin` distinguishes goal-driven vs manual activity; `last_failure`
  keeps an earlier failed turn visible after later healthy turns.
- Peers/devDeps pinned to DSH `0.2.1-rc.2` exact, Cordis `4.0.5`,
  schemastery `~3.18.5`; web-surface capability probe accepts both the
  `webApp` (0.2.1) and legacy `webRuntime` service names.

### Fixed
- GUI boot incompatibility on 0.2.1-rc.2: client entries must declare
  `export const inject` (`locale/configForms/slots`); added dictionaries + the
  settings tab registration path.
- `dsh_get_result(max_chars=800)` could still answer with tens of thousands of
  characters; the new aggregate budget closes the hole while preserving the
  documented per-field behavior.

### Verification
- 298/298 unit tests; release lanes (`npm run test:release`): packed tarball boots
  on official `dsh@0.2.1-rc.2` for both the isolated CLI lane and the real-host
  lane (`PACKED_RELEASE_OK`).
- Frozen wire contract unchanged: 22 tools, same names.
