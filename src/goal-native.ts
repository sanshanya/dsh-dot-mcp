/**
 * Thin mapping layer onto the host's native GoalService (`dsh-goal`,
 * injected as `ctx.goals`). No supervision vocabulary of our own: the goal
 * state machine (active | paused | blocked | complete + clear tombstone),
 * the revision CAS, the round budget, and the armed/disarmed activation
 * edge all live in the host. This module only shapes the wire surface and
 * translates host errors into stable bridge error codes.
 *
 * Host reference: packages/goal/goal (GoalService) — methods take the live
 * Agent handle, resolved through `ctx.agents.get(SessionId)` here.
 */

/** Durable native goal phase (host vocabulary). */
export type NativeGoalPhase = 'active' | 'paused' | 'blocked' | 'complete';

/** Process-local activation edge (never persisted by the host). */
export type NativeGoalActivation = 'armed' | 'disarmed';

/** Host GoalService view, structurally mirrored (no host package import). */
export interface HostGoalView {
  id: string;
  revision: number;
  objective: string;
  phase: NativeGoalPhase;
  blockedReason?: { code: string; message: string };
  maxGoalRounds: number;
  roundsStarted: number;
  createdAt: number;
  updatedAt: number;
  activation: NativeGoalActivation;
}

/** Structural `ctx.goals` handle. */
export interface HostGoalsService {
  get(agent: unknown): HostGoalView | undefined;
  create(agent: unknown, request: { objective: string; maxGoalRounds?: number }): HostGoalView;
  edit(agent: unknown, ref: { id: string; revision: number }, request: { objective?: string; maxGoalRounds?: number }): HostGoalView;
  pause(agent: unknown, ref: { id: string; revision: number }): HostGoalView;
  resume(agent: unknown, ref: { id: string; revision: number }): HostGoalView;
  clear(agent: unknown, ref: { id: string; revision: number }): unknown;
}

/** Structural `ctx` surface this module needs. */
export interface GoalHostContext {
  agents: { get(sessionId: string): unknown };
  goals?: HostGoalsService | undefined;
}

/** Error shape thrown by the host's GoalService. */
interface HostGoalError extends Error {
  code?: string;
}

/** Stable wire shape returned by every dsh_*goal tool. */
export interface NativeGoalWire {
  goal_id: string;
  revision: number;
  phase: NativeGoalPhase;
  objective: string;
  max_goal_rounds: number;
  rounds_started: number;
  created_at: number;
  updated_at: number;
  activation: NativeGoalActivation;
  blocked_reason?: { code: string; message: string };
  session_id: string;
}

/** Map a host view to the wire shape. */
export function nativeGoalWire(sessionId: string, view: HostGoalView): NativeGoalWire {
  return {
    goal_id: view.id,
    revision: view.revision,
    phase: view.phase,
    objective: view.objective,
    max_goal_rounds: view.maxGoalRounds,
    rounds_started: view.roundsStarted,
    created_at: view.createdAt,
    updated_at: view.updatedAt,
    activation: view.activation,
    ...(view.blockedReason === undefined ? {} : { blocked_reason: view.blockedReason }),
    session_id: sessionId,
  };
}

/** The wire error vocabulary lives in its own leaf module; re-exported here for existing importers. */
import { BridgeError, GoalNativeError } from './errors.js';
export { BridgeError, GoalNativeError };

/** Translate host GoalError codes into bridge codes. */
function mapHostError(err: unknown, sessionId: string): never {
  const host = err as HostGoalError;
  const message = host?.message ?? String(err);
  switch (host?.code) {
    case 'GOAL_STALE_REVISION':
      throw new GoalNativeError('REVISION_CONFLICT', message);
    case 'GOAL_NOT_FOUND':
      throw new GoalNativeError('GOAL_NOT_FOUND', message);
    case 'GOAL_ALREADY_EXISTS':
      throw new GoalNativeError('GOAL_ALREADY_EXISTS', message);
    case 'GOAL_INVALID_OBJECTIVE':
      throw new GoalNativeError('GOAL_INVALID', message);
    case 'GOAL_INVALID_MAX_ROUNDS':
      throw new GoalNativeError('GOAL_INVALID', message);
    case 'GOAL_INVALID_TRANSITION':
      throw new GoalNativeError('GOAL_INVALID_TRANSITION', message);
    case 'GOAL_INVALID_EDIT':
      throw new GoalNativeError('GOAL_INVALID', message);
    case 'GOAL_INVALID_BLOCK_REASON':
      throw new GoalNativeError('GOAL_INVALID', message);
    case 'GOAL_AGENT_NOT_LIVE':
      throw new GoalNativeError('SESSION_NOT_LIVE', message);
    default:
      throw new GoalNativeError('GOAL_HOST_ERROR', `host goal service failed for session ${sessionId}: ${message}`);
  }
}

/** Resolve the goals service or fail with a stable code. */
function requireGoals(ctx: GoalHostContext): HostGoalsService {
  const goals = ctx.goals;
  if (goals === undefined) {
    throw new GoalNativeError('GOAL_UNAVAILABLE', 'host goal service (goals) is not injected in this profile');
  }
  return goals;
}

/** Resolve the live agent for a session or fail with the established code. */
export function requireAgent(ctx: GoalHostContext, sessionId: string): unknown {
  const agent = ctx.agents.get(sessionId);
  if (agent === undefined) {
    throw new GoalNativeError('SESSION_NOT_FOUND', `unknown session_id "${sessionId}" or session is not live`);
  }
  return agent;
}

/** Read the current native goal of a session (absent → undefined). */
export function nativeGet(ctx: GoalHostContext, sessionId: string): HostGoalView | undefined {
  const goals = ctx.goals;
  if (goals === undefined) return undefined;
  const agent = ctx.agents.get(sessionId);
  if (agent === undefined) return undefined;
  return goals.get(agent);
}

/** Create a goal on a session. GOAL_ALREADY_EXISTS surfaces unchanged. */
export function nativeCreate(
  ctx: GoalHostContext,
  sessionId: string,
  input: { objective: string; max_goal_rounds?: number },
): HostGoalView {
  const goals = requireGoals(ctx);
  const agent = requireAgent(ctx, sessionId);
  try {
    return goals.create(agent, {
      objective: input.objective,
      ...(input.max_goal_rounds === undefined ? {} : { maxGoalRounds: input.max_goal_rounds }),
    });
  } catch (err) {
    mapHostError(err, sessionId);
  }
}

/** Revision-CAS reference built from the caller's expected revision. */
function refFor(view: HostGoalView, expectedRevision?: number): { id: string; revision: number } {
  return { id: view.id, revision: expectedRevision ?? view.revision };
}

/** Shared guard: the goal exists on this session or throw. */
function requireCurrentGoal(ctx: GoalHostContext, sessionId: string): HostGoalView {
  const view = nativeGet(ctx, sessionId);
  if (view === undefined) {
    throw new GoalNativeError('GOAL_NOT_FOUND', `no native goal on session ${sessionId}`);
  }
  return view;
}

/** Edit objective and/or round cap (native `edit`). */
export function nativeEdit(
  ctx: GoalHostContext,
  sessionId: string,
  input: { objective?: string; max_goal_rounds?: number; expected_revision?: number },
): HostGoalView {
  const goals = requireGoals(ctx);
  const agent = requireAgent(ctx, sessionId);
  const current = requireCurrentGoal(ctx, sessionId);
  if (input.objective === undefined && input.max_goal_rounds === undefined) {
    throw new GoalNativeError('GOAL_INVALID', 'edit requires objective and/or max_goal_rounds');
  }
  try {
    return goals.edit(agent, refFor(current, input.expected_revision), {
      ...(input.objective === undefined ? {} : { objective: input.objective }),
      ...(input.max_goal_rounds === undefined ? {} : { maxGoalRounds: input.max_goal_rounds }),
    });
  } catch (err) {
    mapHostError(err, sessionId);
  }
}

/** Pause the current goal (native `pause`). */
export function nativePause(
  ctx: GoalHostContext,
  sessionId: string,
  expectedRevision?: number,
): HostGoalView {
  const goals = requireGoals(ctx);
  const agent = requireAgent(ctx, sessionId);
  const current = requireCurrentGoal(ctx, sessionId);
  try {
    return goals.pause(agent, refFor(current, expectedRevision));
  } catch (err) {
    mapHostError(err, sessionId);
  }
}

/** Resume the current goal (native `resume`; round budget enforced by host). */
export function nativeResume(
  ctx: GoalHostContext,
  sessionId: string,
  expectedRevision?: number,
): HostGoalView {
  const goals = requireGoals(ctx);
  const agent = requireAgent(ctx, sessionId);
  const current = requireCurrentGoal(ctx, sessionId);
  try {
    return goals.resume(agent, refFor(current, expectedRevision));
  } catch (err) {
    mapHostError(err, sessionId);
  }
}

/** Stop semantics: native `clear` keeps a durable tombstone. */
export function nativeClear(
  ctx: GoalHostContext,
  sessionId: string,
  expectedRevision?: number,
): void {
  const goals = requireGoals(ctx);
  const agent = requireAgent(ctx, sessionId);
  const current = requireCurrentGoal(ctx, sessionId);
  try {
    goals.clear(agent, refFor(current, expectedRevision));
  } catch (err) {
    mapHostError(err, sessionId);
  }
}

/** Short human title derived from the goal text for session headers. */
export function titleFromGoal(goal: string): string {
  const line = goal.trim().split('\n')[0] ?? '';
  const collapsed = line.replace(/\s+/g, ' ').trim();
  return collapsed.length <= 60 ? collapsed : collapsed.slice(0, 57) + '…';
}

// ── goal tool wire results ──────────────────────────────────────────────────

/** Wire output of dsh_control_goal (start/revise/pause/resume). */
export interface GoalStartResult {
  session_id: string;
  status: string;
  goal: NativeGoalWire;
  continuation_required: boolean;
  receipt_storage?: 'memory' | 'disk';
  read_only_lock_hint?: boolean;
  warnings?: string[];
  next_tool_call?: { tool: string; arguments: Record<string, unknown> };
  existing_goal_reused?: boolean;
  revision_unchanged?: boolean;
  /** Set by action=pause: the revision the goal was parked at (same value as goal.revision). */
  checkpoint_revision?: number;
}

/** Shape a start/update result with the established loop contract. */
export function mapGoalStartNative(
  sessionId: string,
  status: string,
  goal: NativeGoalWire,
  extras?: { existing_goal_reused?: boolean; revision_unchanged?: boolean },
): GoalStartResult {
  // Loop contract: an armed active goal keeps driving rounds; keep waiting.
  const waiting = status === 'waiting_for_user' || status === 'waiting_for_approval';
  const running = status === 'running' || (!waiting && goal.phase === 'active' && goal.activation === 'armed');
  return {
    session_id: sessionId,
    status,
    goal,
    continuation_required: running,
    ...(running === false
      ? {}
      : { next_tool_call: { tool: 'dsh_get_task_status', arguments: { session_id: sessionId } } }),
    ...(extras?.existing_goal_reused === true ? { existing_goal_reused: true } : {}),
    ...(extras?.revision_unchanged === true ? { revision_unchanged: true } : {}),
  };
}
