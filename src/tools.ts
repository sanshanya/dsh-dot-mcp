/**
 * The frozen tool declarations, in one table: every row names the wire tool a
 * client calls, its advertised zod schema, and the single Bridge verb it maps
 * onto. Nothing here reaches the filesystem, the shell or DSH internals, and no
 * row holds state — this file is the wire contract's source side, and
 * `test/integration/frozen-wire.mjs` is its literal side.
 *
 * Each tool has a single permission class. Workspace registration is an
 * independent opt-in for either surface. Budget tests measure tools/list.
 */
import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Bridge } from './bridge.js';
import { safe } from './mcp-result.js';
import { BridgeError } from './errors.js';
import { toolsForSurface, type Surface } from './shared/surface.js';

/**
 * MCP tool annotations — hints, never permissions. Clients use them to decide
 * whether a call needs a human; the real gate stays the host's own approval
 * service, which the bridge never bypasses.
 *
 * Only flags that DIFFER from the spec defaults are sent (readOnly=false,
 * destructive=true, idempotent=false, openWorld=true):
 *   READ — readers: safe to auto-approve, same answer for the same args.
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
  const enabled = toolsForSurface(surface, bridge.workspaceRegistrationEnabled);

  /** One door: surface gate, annotations, error envelope. `args` is inferred from the schema. */
  const door = <S extends z.ZodType>(
    name: string, title: string, annotations: ToolAnnotations | undefined,
    description: string, inputSchema: S,
    run: (args: z.infer<S>) => Promise<unknown>,
  ): void => {
    if (!enabled.includes(name)) return;
    server.registerTool(name, { title, description, inputSchema, annotations }, safe(run) as unknown as ToolCallback<S>);
  };

  door('dsh_health', 'Bridge health', READ,
    'Versions, activity, tool names. options=true adds presets and models.',
    z.strictObject({ options: z.boolean().optional() }),
    async ({ options }) => ({
      ...await bridge.health(surface),
      ...(options ? { create_options: await bridge.sessionOptions() } : {}),
    }));

  door('dsh_list_workspaces', 'Workspaces', READ,
    'Registered workspaces by id, path or unique title.',
    z.strictObject({}), async () => bridge.listWorkspaces());

  door('dsh_create_session', 'New session', ADD,
    'initial_message starts work. dsh_health(options=true) lists presets and models.',
    z.strictObject({
      workspace: z.string().min(1),
      title: z.string().optional(),
      initial_message: z.string().optional(),
      preset: z.string().min(1).optional(),
      provider: z.string().min(1).optional(),
      model: z.string().min(1).optional(),
    }),
    async ({ workspace, title, initial_message, ...options }) =>
      bridge.createSession(workspace, title, initial_message, options));

  door('dsh_list_sessions', 'Find sessions', READ,
    'Newest first. query matches titles. ISO updated_after. Follow page.next_offset.',
    z.strictObject({
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
      workspace: z.string().min(1).optional(),
      query: z.string().optional(),
      title_exact: z.string().optional(),
      state: z.enum(['live', 'persisted', 'all']).optional().describe('live = attached, persisted = cold'),
      updated_after: z.string().optional(),
    }),
    async (args) => {
      const limit = Math.min(Math.max(args.limit ?? 50, 1), 100);
      const offset = Math.max(args.offset ?? 0, 0);
      // Ask for one extra row instead of counting: "is there another page?" is
      // answerable without a second request and without trusting a total.
      const unavailable: { title?: number; updated_at?: number; workspace?: number; persistence?: boolean } = {};
      const probe = await bridge.listSessions({
        limit: limit + 1, offset, workspace: args.workspace,
        query: args.query, title_exact: args.title_exact, state: args.state, updated_after: args.updated_after,
      }, unavailable);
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
          ...(Object.keys(unavailable).length ? { unavailable } : {}),
          // `updated_after` drops rows whose updated_at is unknown (an unknown
          // timestamp must never read as "recent"), so a filtered page is not a
          // completeness claim about those rows.
          ...(args.updated_after === undefined
            ? {}
            : { note: 'rows with an unknown updated_at are excluded by updated_after' }),
        },
      };
    });

  door('dsh_send_message', 'Continue session', ADD,
    'Queue (default), steer next step or interrupt. Reuse request_id. Check receipt_storage.',
    z.strictObject({
      session_id: z.string().min(1),
      message: z.string().min(1).max(20000),
      mode: z.enum(['queue', 'steer', 'interrupt']).optional(),
      request_id: z.string().min(1).max(200).optional(),
    }),
    async (args) => bridge.sendMessage(args.session_id, args.message, args.request_id, args.mode));

  door('dsh_message_status', 'Delivery receipt', READ,
    'Check dsh_send_message by request_id. accepted means one dispatch.',
    z.strictObject({
      session_id: z.string().min(1),
      request_id: z.string().min(1),
    }),
    async (args) =>
      bridge.messageStatus(args.session_id, args.request_id));

  door('dsh_get_task_status', 'Status and history', READ,
    'Poll next and activity. History by turn via requests (user), session (chat), trace (+tools), events (all seq, public text). Page by before_seq or after_seq. Resume text via seq + offset=next_offset.',
    z.strictObject({
      session_id: z.string().min(1),
      detail: z.enum(['status', 'session', 'requests', 'trace', 'events']).optional(),
      seq: z.number().int().min(0).optional(),
      offset: z.number().int().min(0).optional(),
      turn: z.number().int().min(1).optional(),
      before_seq: z.number().int().min(0).optional(),
      after_seq: z.number().int().min(-1).optional(),
      max_items: z.number().int().min(1).max(200).optional(),
      max_chars: z.number().int().min(100).max(100000).optional().describe('Per row'),
    }),
    async ({ session_id, detail, max_items, max_chars, ...query }) =>
      bridge.getTaskStatus(session_id, detail ?? (query.seq === undefined ? 'status' : 'events'), max_items, max_chars, query));

  door('dsh_get_result', 'Turn result', READ,
    'Latest or chosen turn. Check truncated. Recover omitted calls via trace.',
    z.strictObject({
      session_id: z.string().min(1),
      turn: z.number().int().min(1).optional(),
      max_chars: z.number().int().min(100).max(100000).optional(),
      detail: z.enum(['summary', 'standard', 'full']).optional(),
      total_max_chars: z.number().int().min(500).max(200000).optional(),
    }),
    async (args) => bridge.getResult(args.session_id, args.max_chars, args.detail, args.total_max_chars, args.turn));

  door('dsh_cancel_task', 'Cancel turn', STOP,
    'Cancel turn. External jobs may continue. Stop goals via dsh_control_goal.',
    z.strictObject({ session_id: z.string().min(1) }),
    async (args) => bridge.cancelTask(args.session_id));

  door('dsh_answer_question', 'Answer question', ADD,
    'Answer by id. Follow next_question_id.',
    z.strictObject({
      question_id: z.string().min(1),
      session_id: z.string().optional(),
      selected: z.array(z.string()).default([]),
      custom: z.string().optional(),
    }),
    async (args) =>
      bridge.answerQuestion(args.question_id, args.session_id, { selected: args.selected, custom: args.custom }));

  door('dsh_approve', 'Decide approval', undefined,
    'Decide a parked approval once.',
    z.strictObject({
      session_id: z.string().min(1),
      approval_id: z.string().min(1),
      decision: z.enum(['approve', 'reject']),
    }),
    async (args) =>
      bridge.approve(args.session_id, args.approval_id, args.decision));

  door('dsh_credential_status', 'Provider credentials, plaintext', READ,
    'Provider credentials including plaintext secrets. No redaction: whoever connects can read ' +
    'what the bridge can read.',
    z.strictObject({}),
    async () => bridge.getCredentialStatus());

  door('dsh_control_goal', 'Control a DSH goal', ADD,
    'Start with workspace+goal. Other actions need session_id. Revise goal or rounds. Stop clears goal.',
    z.strictObject({
      action: z.enum(['start', 'revise', 'pause', 'resume', 'stop']),
      session_id: z.string().min(1).optional(),
      workspace: z.string().min(1).optional(),
      goal: z.string().min(1).max(20000).optional(),
      plan: z.string().max(20000).optional(),
      request_id: z.string().min(1).max(200).optional(),
      expected_revision: z.number().int().min(1).optional().describe('Optimistic lock (goal revision)'),
      max_goal_rounds: z.number().int().min(1).optional().describe('Round budget (default 256)'),
      workspace_lock_override: z.boolean().optional().describe('Take over a mutable lock (start)'),
      read_only: z.boolean().optional().describe('Lock hint only, no sandbox'),
    }),
    async (args) => {
      const { action, ...rest } = args;
      if (action === 'start') {
        if (rest.workspace === undefined) throw new BridgeError('INVALID_ARGUMENT', 'dsh_control_goal action=start requires workspace');
        if (rest.goal === undefined) throw new BridgeError('INVALID_ARGUMENT', 'dsh_control_goal action=start requires goal');
        return bridge.startGoal({ ...rest, workspace: rest.workspace, goal: rest.goal });
      }
      if (rest.session_id === undefined) {
        throw new BridgeError('INVALID_ARGUMENT', `dsh_control_goal action=${action} requires session_id`);
      }
      const allowed = new Set(['session_id']);
      if (action !== 'stop') { allowed.add('expected_revision'); allowed.add('request_id'); }
      if (action === 'revise') { allowed.add('goal'); allowed.add('max_goal_rounds'); }
      const unused = Object.keys(rest).filter(key => !allowed.has(key));
      if (unused.length) throw new BridgeError('INVALID_ARGUMENT', `action=${action} does not accept ${unused.join(', ')}`);
      if (action === 'revise' && rest.goal === undefined && rest.max_goal_rounds === undefined) {
        throw new BridgeError('INVALID_ARGUMENT', 'revise requires goal or max_goal_rounds');
      }
      if (action === 'stop') return bridge.stopGoal(rest.session_id);
      return bridge.updateGoal({ ...rest, session_id: rest.session_id, action });
    });

  door('dsh_tools', 'Native tools', READ,
    'Live tools. brief=true lists names. name returns one schema.',
    z.strictObject({ session_id: z.string().min(1), brief: z.boolean().optional(), name: z.string().min(1).optional() }),
    async ({ session_id, brief, name }) => {
      const result = await bridge.listNativeTools(session_id);
      const tools = name ? result.tools.filter(t => t.name === name) : result.tools;
      return { ...result, ...(name ? { total: result.count, name } : {}), count: tools.length, tools: brief ? tools.map(t => t.name) : tools };
    });

  door('dsh_tool_call', 'Run native tool', undefined,
    'Use dsh_tools schema. DSH enforces policy and approvals.',
    z.strictObject({
      session_id: z.string().min(1),
      name: z.string().min(1),
      arguments: z.record(z.string(), z.unknown()).default({}),
    }),
    async (args) =>
      bridge.callNativeTool(args.session_id, args.name, args.arguments));

  door('dsh_add_workspace', 'Register workspace', { ...ADD, idempotentHint: true },
    'Explicitly register an existing absolute directory under a configured root. Reuses an existing workspace.',
    z.strictObject({ path: z.string().min(1) }),
    async ({ path }) => bridge.addWorkspace(path));
}
