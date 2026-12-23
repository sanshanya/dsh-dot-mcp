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

The profile pins `dsh-dot-mcp` as a `link:` dependency, so rebuilding this tree
refreshes it; the host must recompose (reload/restart) to load new code. This
tree is **v1.4.0**, tested on DSH **0.3.0-rc.4** (the npm latest) with
**cordis 4.2.1** and **schemastery 3.20.1**. Compatibility is declared once, in
`engines.dsh` (`^0.3.0-rc.2`) — the floor stays at the host we were running when
the contract was written; the tested baseline may be newer, never older. The
host ignores `@deepseek-ai/dsh-*` peers when that field is present, and npm
cannot resolve prerelease peer ranges anyway.

Since 0.3 the host builds sessions through `ctx.sessionData` and
`ctx.sessionStore`, and agents through `ctx.agents`; the bridge uses those
directly rather than any private registry.

## The tools: 13 served, 15 available

A deployment serves **one of two surfaces** (config `surface`, switchable live
from the settings panel):

| Surface | Tools | `tools/list` | For |
| --- | --- | --- | --- |
| `core` (default) | **13** | 10,007 chars · ≈2.8k tokens | one door per intent |
| `full` | **15** | 11,077 chars · ≈3.1k tokens | + delivery receipt, plaintext credentials |

Every door carries MCP **annotations**: the 8 readers say `readOnlyHint: true`
(safe to auto-approve), additive writes say `destructiveHint: false`, the one
idempotent stop says `idempotentHint: true`, and the two decisive doors
(`dsh_approve`, `dsh_tool_call`) stay all-default. Only flags that differ from
the spec defaults are sent, so the hints cost ~1.1 kB not ~2.5 kB.

The surface is a **permission** surface, not a display filter: a name outside it
is not registered, so calling it returns `-32602 not found`. `dsh_health` reports
`surface.tier`, the served count, a `tools_sha256` and a `replacements` map
(full-only name → the core door that owns the same verb).

- **Native DSH tools** — `dsh_tools` lists what this session's agent can call
  right now (`ctx.tools.getAll(agent)`: the session's own tool root, not a global
  registry), and `dsh_tool_call` runs one through the host executor — pre-execute
  policy, approvals, guards and output validation all still apply. A parked
  approval is answered with `dsh_approve` as usual.
- **Sessions** — create, list (with `query`/`state`/`updated_after` search),
  inspect (`dsh_get_task_status`, `detail=session` for messages), continue,
  cancel; `dsh_message_status` (delivery receipt) is `full`-only.
- **Native goals** — every verb maps onto the host's own GoalService. One door:
  `dsh_control_goal` with `action=start|revise|pause|resume|stop` (1.4.0).
  start needs `workspace` + `goal`; revise edits objective/rounds; pause parks;
  resume re-arms; stop clears (idempotent). The old goal doors (`dsh_start_goal`,
  `dsh_update_goal`, `dsh_stop_goal`) and the 1.0-era aliases are gone.
- **Waiting is the caller's job** — the two wait doors are gone in 1.3.0
  (`dsh_wait_goal`, `dsh_wait_until_action_required`). Poll
  `dsh_get_task_status`: `next.recommendation` says `wait` / `approve` /
  `answer` / `send_message` / `done`, `next.waiting_on` names the blocker,
  `waiting` carries approval/question ids, `goal.phase` is goal progress.
- **Human in the loop** — approvals and questions park verbatim for the remote
  driver while the host GUI is absent, and settle through `dsh_approve` /
  `dsh_answer_question`; the bridge keeps no policy of its own.
- **Evidence** — `dsh_get_result` (detail tiers + `total_max_chars` total
  budget), snapshot markers on the two read paths, `dsh_health`;
  `dsh_credential_status` is `full`-only and returns plaintext secrets.
- **Workspace boundary** — one mutable session per workspace, idempotent
  `request_id` retries, no process killing on cancel.

The full tool effect matrix, module ownership and wire vocabulary live in
[ARCHITECTURE.md](ARCHITECTURE.md); the frozen tool names the real-boundary
tiers assert are in `test/integration/frozen-wire.mjs`.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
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
- **Approvals relay verbatim.** The host's own hooks decide what asks; when no
  GUI is attached, every question reaches the remote driver and its model.
  Whoever you connect as the MCP client *is* the approval authority.

## Verification tiers

Measured on the DSH 0.3.0-rc.4 baseline: 299 unit tests green, and the packed
release lane green against the real host (both integration lanes).

| Tier | Command | What it proves |
| --- | --- | --- |
| Unit | `npm test` | 299 tests: synthetic contexts, isolated host-service fixtures |
| Release | `npm run test:release` | packs this tree, installs the tarball + official `dsh@0.3.0-rc.4` into a throwaway dir, runs the CLI lane and the real-host lane |
| Live | `BRIDGE_DSH_DIR=... npm run test:live` | boots a real harness checkout and asserts the served `core` vocabulary |
| Probe | `npm run probe -- --expect-sha <sha>` | read-only live check: prints the artifact identity first, asserts the running code is the build you published |
| Golden | `npm run test:golden` | drives the frozen doors over the real wire against a living **`full`-surface** test instance (0.9.x last measured: 87 pass · 0 fail; the 1.4.0 15-door surface is covered by the unit and release lanes) |

## License

MIT. See [LICENSE](LICENSE).

---

**Unofficial community project. Not affiliated with or endorsed by OpenAI or DeepSeek.**
