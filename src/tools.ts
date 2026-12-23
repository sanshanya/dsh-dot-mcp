/**
 * The frozen tool declarations, in one table: every row names the wire tool a
 * client calls, its advertised zod schema, and the single Bridge verb it maps
 * onto. Nothing here reaches the filesystem, the shell or DSH internals, and no
 * row holds state — this file is the wire contract's source side, and
 * `test/integration/frozen-wire.mjs` is its literal side.
 *
 * Two surfaces share this table (`src/shared/surface.ts`):
 *   core  — one door per intent (17). The default.
 *   full  — core plus the four goal aliases, the long-form session inspector,
 *           the delivery receipt and the plaintext credential dump (24).
 * A surface is a permission surface: names outside it are never registered, so
 * the SDK answers `-32602 not found` for them.
 *
 * Every row is one `door()` call: surface gate, MCP annotations, error
 * envelope, and the handler whose `args` type is inferred from the schema.
 * Descriptions are budgeted (test/fixtures/surface-budget.json): a description
 * over 260 chars or a tool over 1,400 fails the suite. They exist to make the
 * first tool choice correct — keep the discriminating "when to use this instead
 * of that" clause, drop the prose around it.
 */
import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Bridge } from './bridge.js';
import { safe } from './mcp-result.js';
import { visibleUnder, type Surface } from './shared/surface.js';

/**
 * MCP tool annotations — hints, never permissions. Clients use them to decide
 * whether a call needs a human; the real gate stays the host's own approval
 * service, which the bridge never bypasses.
 *
 * Only flags that DIFFER from the spec defaults are sent (readOnly=false,
 * destructive=true, idempotent=false, openWorld=true):
 *   READ — the 11 readers: safe to auto-approve, same answer for the same args.
 *   ADD  — starts or answers work: additive (never deletes), otherwise default.
 *   STOP — idempotent cancel: repeating it changes nothing.
 *   DECIDE (approve, native tool call) — all defaults already say "destructive,
 *   open-world, not idempotent": no annotations object at all.
 */
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const ADD = { destructiveHint: false };
const STOP = { idempotentHint: true };

/** Register the tools of one surface on one server, each mapped onto one Bridge verb. */
export function registerBridgeTools(server: McpServer, bridge: Bridge, surface: Surface = 'core'): void {
  // `core` is a subset of `full`, so only the full-only doors need a guard.
  const on = (name: string): boolean => visibleUnder(name, surface);

  /** One door: surface gate, annotations, error envelope. `args` is inferred from the schema. */
  const door = <S extends z.ZodType>(
    name: string, title: string, annotations: ToolAnnotations | undefined,
    description: string, inputSchema: S,
    run: (args: z.infer<S>) => Promise<unknown>,
  ): void => {
    if (!on(name)) return;
    server.registerTool(name, { title, description, inputSchema, annotations }, safe(run) as unknown as ToolCallback<S>);
  };

  door('dsh_health', 'DSH bridge health', READ,
    'Bridge and DSH runtime status: versions, session counts, capability flags, and the active ' +
    'tool surface (tier, tool count, tools hash).',
    z.object({}),
    async () => bridge.health(surface));

  door('dsh_list_workspaces', 'List registered workspaces', READ,
    'List workspaces DSH already registered. Sessions and goals can only be created inside ' +
    'these; arbitrary paths are never opened or auto-registered.',
    z.object({}),
    async () => bridge.listWorkspaces());

  door('dsh_create_session', 'Create a DSH session', ADD,
    'Create a DSH agent session inside a registered workspace. The agent starts immediately; ' +
    'initial_message begins the first turn now. Returns the stable session_id.',
    z.object({
      workspace: z.string().min(1).describe('Workspace id, path or title from dsh_list_workspaces'),
      title: z.string().optional().describe('Optional display title'),
      initial_message: z.string().optional().describe('Optional first message; starts a turn now'),
    }),
    async (args) =>
      bridge.createSession(args.workspace, args.title, args.initial_message));

  door('dsh_list_sessions', 'List DSH sessions', READ,
    'List sessions (live + persisted), newest first. Returns {sessions, page}; page.has_more and ' +
    'page.next_offset tell you whether another page exists, so no empty-page probe is needed.',
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe('Max rows 1-100 (default 50)'),
      offset: z.number().int().min(0).optional().describe('Skip N rows (default 0)'),
      workspace: z.string().optional().describe('Filter to one workspace'),
      query: z.string().optional().describe('Substring match on titles'),
      title_exact: z.string().optional().describe('Exact title match'),
      state: z.enum(['live', 'persisted', 'all']).optional().describe('live = agent attached; persisted = cold'),
      updated_after: z.string().optional().describe('ISO time; unknown updated_at is excluded'),
    }),
    async (args) => {
      const limit = Math.min(Math.max(args.limit ?? 50, 1), 100);
      const offset = Math.max(args.offset ?? 0, 0);
      // Ask for one extra row instead of counting: "is there another page?" is
      // answerable without a second request and without trusting a total.
      const probe = await bridge.listSessions({
        limit: limit + 1, offset, workspace: args.workspace,
        query: args.query, title_exact: args.title_exact, state: args.state, updated_after: args.updated_after,
      });
      const hasMore = probe.length > limit;
      return {
        sessions: hasMore ? probe.slice(0, limit) : probe,
        page: {
          limit,
          offset,
          returned: hasMore ? limit : probe.length,
          has_more: hasMore,
          ...(hasMore ? { next_offset: offset + limit } : {}),
          sort: 'created_at desc',
          // `updated_after` drops rows whose updated_at is unknown (an unknown
          // timestamp must never read as "recent"), so a filtered page is not a
          // completeness claim about those rows.
          ...(args.updated_after === undefined
            ? {}
            : { note: 'rows with an unknown updated_at are excluded by updated_after' }),
        },
      };
    });

  door('dsh_get_session', 'Inspect one DSH session', READ,
    'Full session view: status, workspace, title, agent state, pending work and recent ' +
    'messages (bounded). Prefer dsh_get_task_status with detail=session.',
    z.object({
      session_id: z.string().min(1),
      max_items: z.number().int().min(1).max(200).optional().describe('Max message rows'),
      max_chars: z.number().int().min(100).max(100000).optional().describe('Max chars per message'),
    }),
    async (args) =>
      bridge.getSession(args.session_id, args.max_items, args.max_chars));

  door('dsh_send_message', 'Send a message to a DSH session', ADD,
    'Continue an EXISTING session: joins its durable log and agent loop. mode=queue (default) ' +
    'next turn, steer at a step boundary, interrupt aborts the active turn.',
    z.object({
      session_id: z.string().min(1),
      message: z.string().min(1).max(20000),
      mode: z.enum(['queue', 'steer', 'interrupt']).optional()
        .describe('queue (default), steer at a step boundary, interrupt aborts the turn'),
      request_id: z.string().min(1).max(200).optional()
        .describe('Idempotency key: same key + message is not dispatched twice'),
    }),
    async (args) =>
      bridge.sendMessage(args.session_id, args.message, args.request_id, args.mode));

  door('dsh_message_status', 'Delivery receipt of a sent message', READ,
    'Persisted receipt of a dsh_send_message request_id. state=accepted means exactly one ' +
    'dispatch; replays dedupe, conflicting replays fail IDEMPOTENCY_CONFLICT.',
    z.object({
      session_id: z.string().min(1),
      request_id: z.string().min(1),
    }),
    async (args) =>
      bridge.messageStatus(args.session_id, args.request_id));

  door('dsh_get_task_status', 'Task status of one session', READ,
    'Session status, pending inbox, waiting approvals/questions with ids, todos and goal phase. ' +
    'completed describes the LAST TURN only; goal progress is goal.phase. detail=session adds ' +
    'title, workspace and messages. Prefer dsh_wait_goal for supervised goals.',
    z.object({
      session_id: z.string().min(1),
      detail: z.enum(['status', 'session']).optional()
        .describe('status (default) = status projection; session adds title, workspace, messages'),
      max_items: z.number().int().min(1).max(200).optional()
        .describe('Max message rows when detail=session (default 20)'),
      max_chars: z.number().int().min(100).max(100000).optional()
        .describe('Max chars per message when detail=session (default 4000)'),
    }),
    async (args) =>
      bridge.getTaskStatus(args.session_id, args.detail, args.max_items, args.max_chars));

  door('dsh_get_result', 'Final result of the last turn', READ,
    'Last turn\'s assistant text, status, tool calls, changed files and error. ' +
    'detail=summary|standard|full; total_max_chars caps the whole payload (see truncated.total).',
    z.object({
      session_id: z.string().min(1),
      max_chars: z.number().int().min(100).max(100000).optional().describe('Max chars of assistant text'),
      detail: z.enum(['summary', 'standard', 'full']).optional()
        .describe('summary (leanest) | standard (default) | full (no per-field ceilings)'),
      total_max_chars: z.number().int().min(500).max(200000).optional()
        .describe('Whole-payload ceiling; sets truncated.total when it bites'),
    }),
    async (args) =>
      bridge.getResult(args.session_id, args.max_chars, args.detail, args.total_max_chars));

  door('dsh_cancel_task', 'Cancel the running task', STOP,
    'Cancel the active turn of a live session. No processes are killed ' +
    '(external_jobs_may_run=true). For a supervised goal use dsh_stop_goal.',
    z.object({ session_id: z.string().min(1) }),
    async (args) => bridge.cancelTask(args.session_id));

  door('dsh_answer_question', 'Answer a pending user question', ADD,
    'Answer a question the agent asked (waiting_for_user). Use the question_id from ' +
    'dsh_get_task_status; a multi-question ask is answered one by one.',
    z.object({
      question_id: z.string().min(1),
      session_id: z.string().optional(),
      selected: z.array(z.string()).default([]),
      custom: z.string().optional(),
    }),
    async (args) =>
      bridge.answerQuestion(args.question_id, args.session_id, { selected: args.selected, custom: args.custom }));

  door('dsh_approve', 'Decide one pending approval', undefined,
    'Decide one explicit permission approval (waiting_for_approval) by approval_id. There is no ' +
    'approve-all: each grant is allowed-once, and rejecting fails the call closed.',
    z.object({
      session_id: z.string().min(1),
      approval_id: z.string().min(1),
      decision: z.enum(['approve', 'reject']),
    }),
    async (args) =>
      bridge.approve(args.session_id, args.approval_id, args.decision));

  door('dsh_create_goal', 'Create a DSH goal', ADD,
    'Create a native DSH goal. Same verb as dsh_start_goal, which is the core door.',
    z.object({
      workspace: z.string().min(1).describe('Workspace id, path or title'),
      goal: z.string().min(1).max(20000).describe('The completion objective for DSH'),
      request_id: z.string().min(1).max(200).optional().describe('Idempotency key'),
      max_goal_rounds: z.number().int().min(1).optional().describe('Round budget (host default 256)'),
      workspace_lock_override: z.boolean().optional()
        .describe('Take over an existing mutable workspace lock'),
    }),
    async (args) => bridge.createGoal(args));

  door('dsh_revise_goal', 'Revise a DSH goal', ADD,
    'Substantive edit of an existing goal. Same verb as dsh_update_goal action=revise.',
    z.object({
      session_id: z.string().min(1),
      goal: z.string().max(20000).optional().describe('Replacement objective'),
      expected_revision: z.number().int().min(1).optional().describe('Optimistic lock on the goal revision'),
      max_goal_rounds: z.number().int().min(1).optional().describe('Replacement round budget'),
      request_id: z.string().min(1).max(200).optional(),
    }),
    async (args) => bridge.reviseGoal(args));

  door('dsh_pause_goal', 'Pause a DSH goal', ADD,
    'Park the native goal (durable, disarmed) and stop the in-flight turn. ' +
    'Same verb as dsh_update_goal action=pause.',
    z.object({ session_id: z.string().min(1) }),
    async (args) => bridge.pauseGoal(args.session_id));

  door('dsh_resume_goal', 'Resume a DSH goal', ADD,
    'Re-arm a paused or blocked goal. Same verb as dsh_update_goal action=resume.',
    z.object({
      session_id: z.string().min(1),
      expected_revision: z.number().int().min(1).optional().describe('Optimistic lock on the goal revision'),
      request_id: z.string().min(1).max(200).optional(),
    }),
    async (args) => bridge.resumeGoal(args.session_id, args.request_id, args.expected_revision));

  door('dsh_wait_until_action_required', 'Long wait on a session', READ,
    'Long wait (default 120s, max 300s) returning as soon as the session leaves running/queued — ' +
    'a parked approval/question, a terminal end, or an idle finish.',
    z.object({
      session_id: z.string().min(1),
      wait_seconds: z.number().int().min(1).max(300).optional().describe('Max seconds to wait (default 120)'),
      since_seq: z.number().int().min(0).optional()
        .describe('Client-held cursor: resume progress_delta from this seq'),
    }),
    async (args) =>
      bridge.waitUntilActionRequired(args.session_id, args.wait_seconds, args.since_seq));

  door('dsh_credential_status', 'Provider credentials, plaintext', READ,
    'Provider credentials including plaintext secrets. No redaction: whoever connects can read ' +
    'what the bridge can read.',
    z.object({}),
    async () => bridge.getCredentialStatus());

  door('dsh_start_goal', 'Start a DSH goal', ADD,
    'Create AND arm a native goal: rounds run until complete, blocked, paused or the budget ' +
    'ends. Call dsh_wait_goal immediately after — do not end the turn early.',
    z.object({
      workspace: z.string().min(1).describe('Workspace id, path or title'),
      goal: z.string().min(1).max(20000).describe('Completion objective'),
      plan: z.string().max(20000).optional().describe('Optional plan text'),
      session_id: z.string().optional().describe('Continue this session; omit = new'),
      request_id: z.string().min(1).max(200).optional().describe('Idempotency key'),
      expected_revision: z.number().int().min(1).optional().describe('Optimistic lock on revision'),
      max_goal_rounds: z.number().int().min(1).optional().describe('Round budget (host default 256)'),
      workspace_lock_override: z.boolean().optional()
        .describe('Take over an existing mutable lock'),
      read_only: z.boolean().optional()
        .describe('Read-only audit; coexists with a mutable lock'),
    }),
    async (args) => bridge.startGoal(args));

  door('dsh_update_goal', 'Revise, pause, or resume a DSH goal', ADD,
    'Update an EXISTING goal: revise edits objective/rounds, pause parks it, resume re-arms. ' +
    'Revision-checked via expected_revision. Then call dsh_wait_goal if it re-arms.',
    z.object({
      session_id: z.string().min(1).describe('Existing DSH session that already has a goal'),
      action: z.enum(['revise', 'pause', 'resume']).optional()
        .describe('revise (default), pause, or resume'),
      goal: z.string().max(20000).optional().describe('Replacement objective (revise)'),
      expected_revision: z.number().int().min(1).optional().describe('Optimistic lock on the goal revision'),
      max_goal_rounds: z.number().int().min(1).optional().describe('Replacement round budget (revise)'),
      request_id: z.string().min(1).max(200).optional(),
    }),
    async (args) => bridge.updateGoal(args));

  door('dsh_wait_goal', 'Wait on a supervised DSH goal', READ,
    'Bounded long-poll of one goal (25s, max 30s). While continuation_required is true call it ' +
    'again in this turn; a parked approval or question stops the loop. Never auto-approve.',
    z.object({
      session_id: z.string().min(1),
      wait_seconds: z.number().int().min(1).max(30).optional().describe('Max seconds to wait (default 25)'),
      since_seq: z.number().int().min(0).optional()
        .describe('Client-held cursor: resume progress_delta from this seq'),
    }),
    async (args) =>
      bridge.waitGoal(args.session_id, args.wait_seconds, args.since_seq));

  door('dsh_stop_goal', 'Stop a supervised DSH goal', STOP,
    'Stop or interrupt a supervised goal. Idempotent; fails closed any parked approval or ' +
    'question; does not kill processes.',
    z.object({ session_id: z.string().min(1) }),
    async (args) => bridge.stopGoal(args.session_id));

  door('dsh_tools', 'List the native DSH tools for a session', READ,
    "List the native DSH tools this session's agent can call now (file, shell, web, plugin tools), " +
    'with argument schemas. The set follows the session\'s tool root. Use before dsh_tool_call; ' +
    'dsh_health reports only the bridge surface.',
    z.object({ session_id: z.string().min(1) }),
    async (args) => bridge.listNativeTools(args.session_id));

  door('dsh_tool_call', 'Call a native DSH tool', undefined,
    'Run one native DSH tool in a live session through the host executor: approvals, guards and ' +
    'output policy still apply. Arguments must match dsh_tools. A parked approval is answered with ' +
    'dsh_approve.',
    z.object({
      session_id: z.string().min(1),
      name: z.string().min(1).describe('Native tool name from dsh_tools'),
      arguments: z.record(z.string(), z.unknown()).default({}).describe('Tool arguments object'),
    }),
    async (args) =>
      bridge.callNativeTool(args.session_id, args.name, args.arguments));
}