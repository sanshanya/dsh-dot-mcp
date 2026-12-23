# dsh-dot-mcp

> **One local MCP endpoint onto DeepSeek Harness.** ChatGPT — desktop client,
> Codex, or plain chatgpt.com — creates tasks, continues sessions, starts and
> updates native goals, answers approvals, and reads results. DSH keeps the
> agent loop, tools, skills, subagents, sandbox, approvals, goal lifecycle and
> workspace security model.

![DSH Bridge settings tab](assets/settings-panel.png)

The bridge connects the two sides. It does not replace DSH, modify DSH core, or
route DSH model traffic through ChatGPT.

## Usage paths

| Client | How it reaches the bridge | Notes |
| --- | --- | --- |
| **dot / Codex (local MCP client)** | direct `stdio`, or Streamable HTTP at `127.0.0.1:3456/mcp` | **best experience** — lowest latency, no tunnel |
| **ChatGPT web / desktop connectors** | OpenAI Secure MCP Tunnel (`tunnel-client`) → `127.0.0.1:3456/mcp` | same surface as local clients (13 by default); the tunnel daemon must stay running |

Both speak the identical stateless Streamable HTTP wire. The bridge has **no
token and no auth headers**: the listener is loopback-only and DNS-rebinding
protected (see [Security](#security)).

## Install

```bash
npm run build
dsh plugin --profile web add /path/to/this/tree
```

The profile links this checkout. Rebuild after edits and reload the plugin
in DSH to load the new code. **v1.5.1** was tested with a local DSH
**0.3.0-rc.2** checkout and the **0.3.0-rc.4** package. The compatibility
range is declared in `engines.dsh` (`^0.3.0-rc.2`).

## Using the bridge

A deployment serves **one of two surfaces** (config `surface`, switchable live
from the settings panel):

| Surface | Tools | `tools/list` | For |
| --- | --- | --- | --- |
| `core` (default) | **13** | 8,343 chars · ≈2.3k tokens | one door per intent |
| `full` | **15** | 9,362 chars · ≈2.6k tokens | + delivery receipt, plaintext credentials |

The bridge keeps read-only tools separate from actions so clients can apply
MCP permission hints independently. DSH decides which operations require
approval.

Compare the client's tool list with `dsh_health.surface.tools` after an upgrade.
A stale client can list names the server rejects with `-32602`. Refresh the
client's MCP catalog or reconnect if they differ. The name hash alone cannot
detect changed parameters. Check `bridge.version` and `bridge.artifact_sha256` too.

### Picking up a session by ID

| What you need | Call with `session_id` |
| --- | --- |
| Current blockers, next action, goal | `dsh_get_task_status` |
| The user's own requests | `dsh_get_task_status` with `detail="requests"` |
| Dialogue without host reminders | `dsh_get_task_status` with `detail="session"` |
| What ran in turn 2 | `dsh_get_task_status` with `detail="trace", turn=2` |
| Index every event from the beginning | `dsh_get_task_status` with `detail="events", after_seq=-1` |
| Continue a long row | `dsh_get_task_status` with `seq` and the previous row's `next_offset` as `offset` |
| Turn 2 outcome, files and errors | `dsh_get_result` with `turn=2` |

History starts newest first. Pass `page.next_before_seq` as `before_seq` to
go back, or `snapshot.last_event_seq` as `after_seq` for later events in
ascending order. Follow `page.next_after_seq` while `page.has_more` is true.
Use one cursor at a time and keep the same filter. A full cursor walk over a
fixed snapshot counts each sequence once. On each page, `scanned` equals the
number of returned rows plus the sum of `page.filtered`. The reasons cover
other turns, events outside the requested view, injected messages, messages
without visible text and replayed results. `page.limited_by` identifies a row
or text limit. The event index keeps repeated results with `replay_of`.
Lifecycle events and injected context appear as metadata. Only public message
text, tool arguments and tool result text are included. Non-text message
blocks are counted and private reasoning stays out of the response.

**Page movement and text continuation are independent.** A row can have
`next_offset` even on the last page. For example, given a row with `seq=42`
and `next_offset=4000`, call `dsh_get_task_status` again with the following
arguments and append the returned `text` until `next_offset` disappears.

```json
{ "session_id": "your-session-id", "seq": 42, "offset": 4000 }
```

Offsets count UTF-16 code units. Copy the returned value to preserve emoji.
The chunk contains only the source text. Do not pass a turn or page cursor
with `seq`. Pair trace calls and results by turn, step and `call_id`.
File paths come from edit arguments. Inspect the trace for shell writes.

The `turn` filter on status applies to history only. Top-level status and
`next` always describe the session now. For a historical verdict use
`dsh_get_result(turn=...)`. Omit `turn` for the latest turn and the current
goal projection. Check `truncated` and `omitted_counts` even with
`detail="full"`. The host still limits assistant text and the call list.
Recover individual text and arguments from the paged trace. When a response
cannot fit `total_max_chars`, `truncated.over_budget` reports the actual size.

### Reading progress and handling retries

- `activity` gives the last event, time since that event, and any open turn,
  step and unmatched tool calls. Silence alone never triggers a retry or a
  timeout. An open turn without a live driver can have status `unknown`.
- `next.recommendation="review"` means inspect the current state before acting.
  Check queued messages, a paused or blocked goal, and any failed turn.
  Only `source="parked"` ids can be settled through this bridge. For log-only
  requests check DSH. Polling never sends another message or releases a lock.
- A filtered session search reports missing metadata in `page.unavailable`.
  Cold sessions can lack a cached title or update time. Remove the filter
  and inspect the session by id when completeness matters.
- An existing session with failed setup returns `SESSION_PARTIAL` with the id,
  stage and initial message state. Check `warnings` after a successful create.
  A missing native tool result has unknown effects. Inspect before retrying.
- Use a stable `request_id` for message sends and goal start, revise, pause or
  resume. `receipt_storage="memory"` means a restart loses the retry record.
  Disk receipts also have a retention limit of 256 entries and a 64 KiB
  ceiling for message receipts. An expired key can dispatch work again.
  Unknown keys and arguments unused by a goal action are rejected.

### Starting and controlling work

Call `dsh_health(options=true)` for the preset and model catalog. Supply
`preset` or a `provider` and `model` pair to `dsh_create_session` when
overriding defaults. For a goal on that session, pass its id and workspace to
`dsh_control_goal(action="start", ...)`. A goal's `read_only` flag only affects
workspace locking for newly created sessions. The response reports the
effective `read_only_lock_hint`. DSH retains control of permissions and sandboxing.

| Intent | Tool |
| --- | --- |
| Find a workspace or session | `dsh_list_workspaces` and `dsh_list_sessions` |
| Start a session or continue one | `dsh_create_session` or `dsh_send_message` |
| Start, revise, pause, resume or stop a goal | `dsh_control_goal` with the matching `action` |
| Cancel a single turn | `dsh_cancel_task`. External jobs may keep running. |
| Check progress | Poll `dsh_get_task_status`. Read `next.recommendation`, `waiting` and `goal.phase`. |
| Reply to a pending request | `dsh_approve` for one permission decision or `dsh_answer_question` for one answer |
| Discover live DSH tools | `dsh_tools(brief=true)` for names, then `dsh_tools(name=...)` for one schema |
| Execute a native tool | `dsh_tool_call` through the DSH executor, including its guards and approvals |
| Check delivery on full | `dsh_message_status` with the original `request_id` and `session_id` |

See [ARCHITECTURE.md](ARCHITECTURE.md) for tool effects and module ownership.
The integration tests check tool names against `test/integration/frozen-wire.mjs`.

## Configuration

Both surfaces gain one additional tool, `dsh_add_workspace(path)`, only when
the host configures `workspaceRoots`. This file-only setting accepts an array
of existing absolute directories. For example, set
`workspaceRoots: ["/home/me/projects"]` on the `dot-mcp` row and reload the
plugin. Registration resolves symlinks and calls DSH's registry for a real
directory inside a configured root. It never creates directories. Removing
a root disables future registration there and leaves existing registrations
intact. Sessions and goals never register paths implicitly.

| Key | Default | Meaning |
| --- | --- | --- |
| `workspaceRoots` | `[]` | optional workspace registration roots |
| `transport` | `http` | `http` (Streamable HTTP) or `stdio` |
| `host` / `port` | `127.0.0.1` / `3456` | bind; non-loopback is refused unconditionally |
| `resultMaxChars` / `resultMaxItems` | `8000` / `50` | tool-result caps |
| `sessionMaxItems` / `sessionMaxChars` | `20` / `4000` | session-history caps |
| `logLevel` | `info` | bridge log verbosity |
| `autoApproveEscalations` | `false` | grant every escalation ask instead of parking it (unattended mode; grants are logged at `warn`) |
| `enabled` | `true` | master switch: off refuses all MCP traffic with 503 while `/status` stays reachable |
| `surface` | `core` | `core` (13 tools, one door per intent) or `full` (15: the two diagnostics) |

The budget/behavior rows are **volatile**: edit them live under
设置 → 内置插件 → "DSH 桥 (dot-mcp)" (the tab in the screenshot), written back
atomically to the profile `cordis.patch.yml` and applied without a restart.
That panel also shows live state (`GET /status`: sessions, uptime, versions),
and offers **restart / stop / resume** over `enabled`. `transport`/`host`/`port`
stay file-only by design — changing a listener always needs a restart.

## Security

- **No authentication.** Any local *process* that can reach
  `127.0.0.1:<port>` can drive every tool the surface serves. Browser pages are fenced by
  DNS-rebinding protection (non-loopback `Host`/`Origin` refused). If you put it
  behind a proxy or tunnel yourself, front it with your own auth.
- **No secret scrubbing.** Tool outputs and logs carry caller/agent text
  verbatim, and `dsh_credential_status` returns plaintext provider credential
  values. Connect nothing you would not hand your API keys to.
- **Retry records.** New writes to `message-receipts.json` and
  `goal-requests.json` store SHA-256 digests for payloads. Earlier versions
  wrote JSON payloads in fingerprint fields. The bridge converts old keys in
  memory on startup. Each file changes on its next successful save. Old
  files and backups may still contain text. The DSH session log is unchanged.
- **Approvals relay verbatim.** The host's own hooks decide what asks; when no
  GUI is attached, every question reaches the remote driver and its model.
  Whoever you connect as the MCP client *is* the approval authority.

## Verification tiers

Measured on the DSH 0.3.0-rc.4 baseline: 319 unit tests green, and the packed
release lane green against the real host (both integration lanes).

| Tier | Command | What it proves |
| --- | --- | --- |
| Unit | `npm test` | 319 tests covering synthetic contexts, isolated host-service fixtures |
| Release | `npm run test:release` | packs this tree, installs the tarball + official `dsh@0.3.0-rc.4` into a throwaway dir, runs the CLI lane and the real-host lane |
| Live | `BRIDGE_DSH_DIR=... npm run test:live` | boots a real harness checkout and asserts the served `core` vocabulary |
| Probe | `npm run probe -- --expect-sha <sha>` | read-only live check: prints the artifact identity first, asserts the running code is the build you published |
| Golden | `npm run test:golden` | drives the frozen doors over the real wire against a living **`full`-surface** test instance (0.9.x last measured: 87 pass · 0 fail; the 1.5.1 15-door surface is covered by the unit and release lanes) |

## License

MIT. See [LICENSE](LICENSE).

---

**Unofficial community project. Not affiliated with or endorsed by OpenAI or DeepSeek.**
