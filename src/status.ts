/**
 * Pure status derivation over DSH state. No DSH imports beyond types, so the
 * rules are unit-testable with fixture events. The vocabulary is deliberately
 * DSH-native where DSH has a word for it ('idle', 'running', turn-end
 * reasons) and adds the bridge-level waiting states the protocol needs.
 */
import type { SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session';

/** Bridge-level session status vocabulary. */
export type BridgeStatus =
  | 'idle' // live session, no turn in flight, no pending work, no terminal turn yet
  | 'queued' // messages pending in the agent inbox, driver not yet running
  | 'running' // the DSH agent driver is actively working
  | 'waiting_for_user' // a user-question is parked and awaits an answer
  | 'waiting_for_approval' // a permission approval is parked and awaits a decision
  | 'completed' // last turn ended completed
  | 'failed' // last turn ended with an error
  | 'cancelled' // last turn ended aborted (cancelled)
  | 'blocked' // last turn ended blocked (DSH turn-end reason)
  | 'max-tokens' // last turn ended max-tokens (DSH turn-end reason)
  | 'interrupted' // last turn ended interrupted (crash-orphan closed on reload)
  | 'forked' // fork seed closes an inherited open turn; not task completion
  | 'unknown'; // no durable outcome for the latest turn or cold session

export interface StatusInput {
  /** Whether the session is live in this process. */
  live?: boolean;
  /** The live agent's status, when live. */
  agentStatus?: 'idle' | 'running';
  /** Whether the live agent inbox holds pending messages. */
  hasPendingInbox?: boolean;
  /** Bridge-parked approvals for this session. */
  pendingApprovals: number;
  /** Bridge-parked user questions for this session. */
  pendingQuestions: number;
  /** The session event log (live or persisted). */
  events: readonly SessionEvent[];
}

/** The last turn/end reason in the log, if any. */
export function lastTurnEnd(events: readonly SessionEvent[]): { turn: number; reason: TurnEndReason } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === 'turn/end') {
      return { turn: event.data.turn, reason: event.data.reason };
    }
  }
  return undefined;
}

/** Derive the bridge status from a DSH state snapshot. */
export function deriveStatus(input: StatusInput): BridgeStatus {
  if (input.pendingApprovals > 0) return 'waiting_for_approval';
  if (input.pendingQuestions > 0) return 'waiting_for_user';
  if (input.agentStatus === 'running') return 'running';
  if (input.hasPendingInbox) return 'queued';
  const boundary = input.events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end');
  if (boundary?.type === 'turn/start') return 'unknown';
  const last = boundary?.data;
  if (last === undefined) return input.live === false ? 'unknown' : 'idle';
  switch (last.reason.kind) {
    case 'completed':
      return 'completed';
    case 'error':
      return 'failed';
    case 'aborted':
      return 'cancelled';
    default:
      return last.reason.kind; // blocked | max-tokens | interrupted | forked
  }
}

/** One message pending in a session's inbox lists (cold fold of splice events). */
export interface PendingFold {
  nextTurn: number;
  nextStep: number;
}

/**
 * Fold the durable 'agent/inbox/spliced' events to recover pending-message
 * counts for a session that is not live (its Inbox projection is not
 * replayed into memory). Mirrors the Inbox splice semantics.
 */
export function foldPendingMessages(events: readonly SessionEvent[]): PendingFold {
  const lists: { 'next-turn': string[]; 'next-step': string[] } = { 'next-turn': [], 'next-step': [] };
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced') continue;
    const { target, start, removedCount, inserted } = event.data;
    const list = lists[target];
    const clamp = Math.max(0, Math.min(start, list.length));
    const remove = removedCount === undefined ? list.length - clamp : Math.min(removedCount, list.length - clamp);
    list.splice(clamp, remove, ...inserted.map((message) => message.id));
  }
  return { nextTurn: lists['next-turn'].length, nextStep: lists['next-step'].length };
}

/** Only these statuses keep a wait loop alive. Never treat idle as running. */
export function isActiveStatus(status: BridgeStatus): boolean {
  return status === 'running' || status === 'queued';
}

/** Durable end states: no further turns will run without new input. */
export function isTerminalStatus(status: BridgeStatus): boolean {
  return (
    status === 'completed'
    || status === 'failed'
    || status === 'cancelled'
    || status === 'blocked'
    || status === 'max-tokens'
    || status === 'interrupted'
    || status === 'forked'
  );
}

