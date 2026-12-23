/**
 * Fold a session event log into structured Goal facts.
 * Success is taken from tool/call arguments + tool/result, never from
 * assistant summary text.
 */
import { BridgeError } from './errors.js';
import { classifyCommand, type CommandKind } from './command-classify.js';

export type ActionKind = CommandKind;

/** Minimal event shape so this module stays unit-testable without DSH types. */
export interface LooseEvent {
  type: string;
  seq: number;
  time?: number;
  data?: unknown;
}

export interface ToolFact {
  seq: number;
  /** Call sequence lets a read-back prove it started after the mutation settled. */
  callSeq?: number;
  callId: string;
  name: string;
  kinds: ActionKind[];
  ok: boolean;
  errorCode?: string;
  resultText?: string;
  /** The preview retains whole lines from both ends; omitted middle is not evidence. */
  resultTruncated?: boolean;
  exitCode?: number;
  command?: string;
  /** Explicit tool execution directory; omitted means the session workspace. */
  workdir?: string;
  filePath?: string;
}

export interface SessionFacts {
  lastSeq?: number;
  todos?: { content: string; status: string }[];
  tools: ToolFact[];
  lastTurnReason?: string;
}

const RESULT_TEXT_CAP = 800;
const COMMAND_KEYS = ['command', 'cmd', 'script', 'command_line'];
/**
 * Path-carrying argument keys — ONE list. PATH_ARG_KEYS (changed-files scan,
 * edit tools only) is this list minus the call-args-only 'target'.
 */
const PATH_KEYS = [
  'file_path', 'path', 'filepath', 'target',
  'old_path', 'new_path', 'src', 'dest', 'old_file', 'new_file',
];
const PATH_ARG_KEYS = PATH_KEYS.filter((key) => key !== 'target');


function extractFilePath(args: Record<string, unknown>): string | undefined {
  for (const key of PATH_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}


export function parseArgsJson(raw: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(raw) as unknown;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // ignore malformed tool arguments
  }
  return undefined;
}

export function extractCommand(args: Record<string, unknown>): string | undefined {
  for (const key of COMMAND_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  const commands = args.commands;
  if (Array.isArray(commands)) {
    const joined = commands.filter((item): item is string => typeof item === 'string').join('\n');
    if (joined.trim() !== '') return joined;
  }
  return undefined;
}

function resultTextOf(data: Record<string, unknown>): string {
  const content = asRecord(data.message)?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block !== null && typeof block === 'object') {
      const rec = block as Record<string, unknown>;
      if (typeof rec.content === 'string') parts.push(rec.content);
      else if (typeof rec.text === 'string') parts.push(rec.text);
    }
  }
  return parts.join('\n');
}

function boundedResultText(text: string): string {
  if (text.length <= RESULT_TEXT_CAP) return text;
  const marker = '\n…[truncated]\n';
  const headLimit = 200;
  const tailStart = text.length - (RESULT_TEXT_CAP - headLimit - marker.length);
  // Never turn a cut line into a fake summary line. Test-runner totals normally
  // live at the tail, which the previous head-only preview silently discarded.
  const headEnd = text.lastIndexOf('\n', headLimit);
  const tailEnd = text.indexOf('\n', tailStart - 1);
  return text.slice(0, headEnd < 0 ? 0 : headEnd) + marker
    + (tailEnd < 0 ? '' : text.slice(tailEnd + 1));
}

function resultIsError(data: Record<string, unknown>): boolean {
  if (data.error !== undefined || data.isError === true) return true;
  const message = asRecord(data.message);
  if (message?.isError === true) return true;
  const content = message?.content;
  return Array.isArray(content) && content.some(block => asRecord(block)?.isError === true);
}

/**
 * The owned runner's appended exit marker — ONE source for extraction
 * (resultExitCode below) and cleaning (result-schema's cleanToolOutput).
 */
const EXIT_MARKER_RE = /^(?:\[exit code:\s*(-?\d+)\]|(?:exit code|process exited with code):?\s*(-?\d+))\s*$/gmi;

/** Remove every runner exit-marker line from a result preview. */
export function stripExitMarkers(text: string): string {
  return text.replace(EXIT_MARKER_RE, '').trimEnd();
}

function resultExitCode(data: Record<string, unknown>, text: string): number | undefined {
  const message = asRecord(data.message);
  const explicit = data.exitCode ?? message?.exitCode;
  if (typeof explicit === 'number' && Number.isSafeInteger(explicit)) return explicit;
  // Parse the FULL text, not the bounded preview, and use the last marker
  // when stdout also contained one.
  const markers = [...text.matchAll(EXIT_MARKER_RE)];
  const last = markers[markers.length - 1];
  if (last === undefined) return undefined;
  const code = Number(last[1] ?? last[2]);
  return Number.isSafeInteger(code) ? code : undefined;
}

/**
 * Shared tool/process outcome for facts, turn reads and polling deltas.
 * Unknown process exits retain tool-level success without inventing exit zero;
 * malformed top-level data fails closed. Always inspect text before truncation.
 */
export function toolResultOutcome(data: unknown): { ok: boolean; exitCode?: number } {
  const record = asRecord(data);
  if (record === undefined) return { ok: false };
  const exitCode = resultExitCode(record, resultTextOf(record));
  const ok = !resultIsError(record) && (exitCode === undefined || exitCode === 0);
  return { ok, ...(exitCode === undefined ? {} : { exitCode }) };
}

function resultErrorCode(data: Record<string, unknown>): string | undefined {
  const error = data.error as { code?: string } | undefined;
  if (typeof error?.code === 'string' && error.code !== '') return error.code;
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

// Polling status only needs the most recent todo snapshot. Do not parse
// every historical shell command and result just to find it.
export function latestTodos(events: readonly LooseEvent[]): SessionFacts['todos'] {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.type !== 'todo/write') continue;
    const list = asRecord(event.data)?.todos;
    if (!Array.isArray(list)) continue;
    return list.flatMap(item => {
      const rec = asRecord(item);
      return typeof rec?.content === 'string'
        ? [{ content: rec.content, status: typeof rec.status === 'string' ? rec.status : 'pending' }]
        : [];
    });
  }
  return undefined;
}

/** Fold tool/call + tool/result + todo/write + turn/end into facts. */
export function foldSessionFacts(events: readonly LooseEvent[]): SessionFacts {
  const tools: ToolFact[] = [];
  const open = new Map<string, { seq: number; name: string; command?: string; workdir?: string; filePath?: string; kinds: ActionKind[] }>();
  const todos = latestTodos(events);
  let lastTurnReason: string | undefined;
  let lastSeq: number | undefined;

  for (const event of events) {
    lastSeq = event.seq;
    const data = asRecord(event.data);
    if (event.type === 'turn/end' && data !== undefined) {
      const reason = asRecord(data.reason);
      if (typeof reason?.kind === 'string') lastTurnReason = reason.kind;
    } else if (event.type === 'tool/call' && data !== undefined) {
      const callId = typeof data.callId === 'string' ? data.callId : undefined;
      const name = typeof data.name === 'string' ? data.name : 'unknown';
      const rawArgs = typeof data.arguments === 'string' ? data.arguments : '';
      const args = rawArgs === '' ? undefined : parseArgsJson(rawArgs);
      const command = args === undefined ? undefined : extractCommand(args);
      const workdir = typeof args?.workdir === 'string' && args.workdir.trim() !== '' ? args.workdir : undefined;
      const filePath = args === undefined ? undefined : extractFilePath(args);
      const kinds = command === undefined ? [] : classifyCommand(command);
      if (kinds.length === 0) kinds.push('unknown');
      if (callId !== undefined) {
        open.set(callKey(data.turn, data.step, callId), {
          seq: event.seq,
          name,
          ...(command === undefined ? {} : { command }),
          ...(workdir === undefined ? {} : { workdir }),
          ...(filePath === undefined ? {} : { filePath }),
          kinds,
        });
      }
    } else if (event.type === 'tool/result' && data !== undefined) {
      const message = asRecord(data.message);
      const source = message === undefined ? undefined : asRecord(message.source);
      const callId = typeof source?.callId === 'string' ? source.callId : undefined;
      const opened = callId === undefined ? undefined : open.get(callKey(data.turn, data.step, callId));
      if (opened !== undefined && callId !== undefined) {
        open.delete(callKey(data.turn, data.step, callId));
        const fullText = resultTextOf(data);
        const text = boundedResultText(fullText);
        const { ok, exitCode } = toolResultOutcome(data);
        const errorCode = resultErrorCode(data);
        tools.push({
          seq: event.seq,
          callSeq: opened.seq,
          callId,
          name: opened.name,
          kinds: opened.kinds,
          ok,
          ...(errorCode === undefined ? {} : { errorCode }),
          ...(text === '' ? {} : { resultText: text }),
          ...(fullText.length > RESULT_TEXT_CAP ? { resultTruncated: true } : {}),
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(opened.command === undefined ? {} : { command: opened.command }),
          ...(opened.workdir === undefined ? {} : { workdir: opened.workdir }),
          ...(opened.filePath === undefined ? {} : { filePath: opened.filePath }),
        });
      }
    }
  }

  return {
    ...(lastSeq === undefined ? {} : { lastSeq }),
    ...(todos === undefined ? {} : { todos }),
    tools,
    ...(lastTurnReason === undefined ? {} : { lastTurnReason }),
  };
}

export function lastEventSeq(events: readonly LooseEvent[]): number | undefined {
  const last = events[events.length - 1];
  return last === undefined ? undefined : last.seq;
}

export function commandForCall(
  events: readonly { type: string; data?: unknown }[] | undefined,
  callId?: string,
): string | undefined {
  if (events === undefined || callId === undefined) return undefined;
  for (const event of events) {
    if (event.type !== 'tool/call') continue;
    const data = event.data as Record<string, unknown> | undefined;
    if (data === undefined || data.callId !== callId) continue;
    const raw = typeof data.arguments === 'string' ? data.arguments : '';
    const args = raw === '' ? undefined : parseArgsJson(raw);
    return args === undefined ? undefined : extractCommand(args);
  }
  return undefined;
}

import type { SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-tool-todo';

/* ── 会话读投影（前 session-view.ts）：turn span / 助手文本/工具调用/
   changedFiles/摘要行——与上方折叠同属"对话读模型"一域 ────────────────── */

/** One turn's span in the log. */
export interface TurnSpan {
  turn: number;
  startSeq: number;
  endSeq: number;
  reason?: TurnEndReason;
}

/** The last turn that ended (or is still open), scanning from the tail. */
export function lastTurnSpan(events: readonly SessionEvent[]): TurnSpan | undefined {
  let open: TurnSpan | undefined;
  let lastEnd: TurnSpan | undefined;
  for (const event of events) {
    if (event.type === 'turn/start') {
      open = { turn: event.data.turn, startSeq: event.seq, endSeq: event.seq };
    } else if (event.type === 'turn/end' && open !== undefined && open.turn === event.data.turn) {
      open = { ...open, endSeq: event.seq, reason: event.data.reason };
      lastEnd = open;
      open = undefined;
    }
  }
  // An open turn is the most recent activity and must win: a consumer
  // polling a running task needs the in-flight turn, not the last completed
  // one. Only when no turn is open does the last ended turn count.
  return open ?? lastEnd;
}

/** Concatenated text content of assistant messages inside one turn. */
export function assistantTextForTurn(events: readonly SessionEvent[], turn: number): string {
  const parts: string[] = [];
  for (const event of events) {
    if (event.type !== 'assistant/message' || event.data.turn !== turn) continue;
    const text = event.data.message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('');
    if (text !== '') parts.push(text);
  }
  return parts.join('\n');
}

/** One past-terminal turn worth flagging in audit trails (never 'completed'). */
export interface FailureSummary {
  turn: number;
  seq: number;
  kind: string;
  code?: string;
  message?: string;
}

/**
 * The newest non-completed turn/end strictly before `beforeTurn`. A later
 * healthy turn must not delete the failure trail from the wire (P0-03), but
 * note this answers from the event buffer's tail: old failures beyond the
 * retention window are gone by design of the runtime, not by omission here.
 */
export function lastFailureBefore(events: readonly SessionEvent[], beforeTurn?: number): FailureSummary | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.type !== 'turn/end') continue;
    const data = asRecord(event.data);
    if (data === undefined || typeof data.turn !== 'number') continue;
    if (beforeTurn !== undefined && (data.turn as number) >= beforeTurn) continue;
    const reason = asRecord(data.reason);
    const kind = typeof reason?.kind === 'string' ? reason.kind as string : 'unknown';
    if (kind === 'completed') continue;
    const error = asRecord(reason?.error);
    return {
      turn: data.turn as number,
      seq: event.seq,
      kind,
      ...(error === undefined || typeof error.code !== 'string'
        ? {}
        : { code: error.code as string, ...(typeof error.message === 'string' ? { message: error.message as string } : {}) }),
    };
  }
  return undefined;
}

/** One model-requested tool invocation inside a turn, paired with its result. */
export interface ToolCallInfo {
  callId: string;
  name: string;
  /** Raw arguments JSON exactly as the model produced it. */
  arguments: string;
  isError?: boolean;
  error?: { name: string; code: string };
}

/** Tool calls of one turn in call order, paired with their results. */
export function toolCallsForTurn(events: readonly SessionEvent[], turn: number, maxItems: number): ToolCallInfo[] {
  const calls = new Map<string, ToolCallInfo>();
  const order: ToolCallInfo[] = [];
  for (const event of events) {
    const data = asRecord(event.data);
    if (data === undefined) continue;
    if (event.type === 'tool/call' && data.turn === turn && typeof data.callId === 'string') {
      const callId = data.callId;
      const call = { callId, name: data.name as string, arguments: data.arguments as string };
      calls.set(callKey(turn, data.step, callId), call);
      order.push(call);
    } else if (event.type === 'tool/result' && data.turn === turn) {
      const source = asRecord(asRecord(data.message)?.source);
      const callId = typeof source?.callId === 'string' ? source.callId : undefined;
      if (callId !== undefined) {
        const call = calls.get(callKey(turn, data.step, callId));
        if (call !== undefined && call.isError === undefined) {
          call.isError = !toolResultOutcome(data).ok;
          if (data.error !== undefined) call.error = data.error as { name: string; code: string };
        }
      }
    }
  }
  return order.slice(-maxItems);
}

/** Tool names whose arguments carry a file path and that mutate files. */
const EDIT_TOOL_NAMES = new Set([
  'write', 'edit', 'str_replace', 'insert', 'replace', 'apply_patch', 'str-replace-editor',
  'rename', 'move', 'delete', 'rm', 'cp', 'mv',
]);
/**
 * Files edit tools named, in first-seen order (data-driven from the log).
 * turn undefined = the whole log; otherwise only that turn (audit B#3: this
 * is the single owner for both changed_files wire fields).
 */
export function collectChangedFiles(events: readonly LooseEvent[], turn?: number): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const event of events) {
    if (event.type !== 'tool/call') continue;
    const data = event.data as { turn?: unknown; name?: unknown; arguments?: unknown } | undefined;
    if (turn !== undefined && data?.turn !== turn) continue;
    if (data === undefined || typeof data.name !== 'string' || !EDIT_TOOL_NAMES.has(data.name)) continue;
    if (typeof data.arguments !== 'string') continue;
    let args: unknown;
    try {
      args = JSON.parse(data.arguments);
    } catch {
      continue;
    }
    if (args === null || typeof args !== 'object') continue;
    for (const key of PATH_ARG_KEYS) {
      const value = (args as Record<string, unknown>)[key];
      if (typeof value === 'string' && value !== '' && !seen.has(value)) {
        seen.add(value);
        paths.push(value);
      }
    }
  }
  return paths;
}

/** Event index and public text projections. Never serialize a raw event. */
export interface MessageRow {
  seq: number;
  time: string;
  turn?: number;
  role: 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'event' | 'context';
  text: string;
  event_type?: string;
  source?: string;
  step?: number;
  metadata_only?: true;
  non_text_blocks?: number;
  replay_of?: number;
  call_id?: string;
  name?: string;
  ok?: boolean;
  exitCode?: number;
  truncated?: true;
  text_chars?: number;
  offset?: number;
  next_offset?: number;
}

export interface HistoryQuery {
  turn?: number;
  before_seq?: number;
  after_seq?: number;
  seq?: number;
  offset?: number;
}

type HistoryDetail = 'session' | 'requests' | 'trace' | 'events';
type Filter = 'other_turn' | 'outside_view' | 'injected' | 'no_visible_text' | 'replayed_result';
type Counts = Partial<Record<Filter, number>>;

export interface HistoryPage {
  messages: MessageRow[];
  page: {
    view: HistoryDetail;
    order: 'asc' | 'desc';
    scanned: number;
    filtered: Counts;
    has_more: boolean;
    limited_by?: 'max_items' | 'text_budget';
    next_before_seq?: number;
    next_after_seq?: number;
  };
}

function splitPair(text: string, index: number): boolean {
  return index > 0 && index < text.length && text.charCodeAt(index - 1) >= 0xd800
    && text.charCodeAt(index - 1) <= 0xdbff && text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) <= 0xdfff;
}

/** A chunk contains only source text, so it is safe to concatenate with the next. */
function textChunk(text: string, offset: number, maxChars: number): Pick<MessageRow, 'text' | 'text_chars' | 'offset' | 'truncated' | 'next_offset'> {
  if (offset > text.length || splitPair(text, offset)) {
    throw new BridgeError('INVALID_ARGUMENT', 'offset must be a valid UTF-16 boundary within this text');
  }
  let end = Math.min(offset + maxChars, text.length);
  if (splitPair(text, end)) end += end === offset + 1 ? 1 : -1;
  return {
    text: text.slice(offset, end),
    ...(end < text.length || offset > 0 ? { text_chars: text.length, offset } : {}),
    ...(end < text.length ? { truncated: true, next_offset: end } : {}),
  };
}

function callKey(turn: unknown, step: unknown, callId: string): string {
  return JSON.stringify([turn, step, callId]);
}

/** Exclusive cursors keep page boundaries stable when a session grows. */
export function historyPage(
  events: readonly SessionEvent[],
  maxItems: number,
  maxChars: number,
  query: HistoryQuery = {},
  detail: HistoryDetail = 'session',
): HistoryPage {
  if (!Number.isSafeInteger(maxItems) || maxItems < 1 || !Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new BridgeError('INVALID_ARGUMENT', 'History limits must be positive integers');
  }
  const forward = query.after_seq !== undefined;
  const messages: MessageRow[] = [];
  const index = detail === 'events';
  const tools = index || detail === 'trace';
  const turns = new Map<number, number>();
  const results = new Map<string, number>();
  const copies = new Map<number, number>();
  let turn: number | undefined;
  for (const event of events) {
    if (event.type === 'turn/start') turn = event.data.turn;
    const ownTurn = asRecord(event.data)?.turn;
    if (typeof ownTurn === 'number') turns.set(event.seq, ownTurn);
    else if (turn !== undefined) turns.set(event.seq, turn);
    if (event.type === 'turn/end') turn = undefined;
    if (tools && event.type === 'tool/result') {
      const id = event.data.message.source?.callId;
      if (id === undefined) continue;
      const key = callKey(event.data.turn, event.data.step, id);
      const original = results.get(key);
      if (original === undefined) results.set(key, event.seq);
      else copies.set(event.seq, original);
    }
  }

  const filtered: Counts = {};
  // Filters past the last delivered row belong to the NEXT page if we stop
  // at a limit. Count each seq exactly once over a complete cursor walk.
  let pending: Counts = {};
  const skip = (reason: Filter): void => { pending[reason] = (pending[reason] ?? 0) + 1; };
  const flush = (): void => {
    for (const reason of Object.keys(pending) as Filter[]) filtered[reason] = (filtered[reason] ?? 0) + pending[reason]!;
    pending = {};
  };
  let limit: HistoryPage['page']['limited_by'];
  let remaining = Math.max(32000, maxChars);
  for (let i = forward ? 0 : events.length - 1; i >= 0 && i < events.length; i += forward ? 1 : -1) {
    const event = events[i];
    if (query.seq !== undefined && event.seq !== query.seq) continue;
    if (query.before_seq !== undefined && event.seq >= query.before_seq) continue;
    if (query.after_seq !== undefined && event.seq <= query.after_seq) continue;
    const rowTurn = turns.get(event.seq);
    if (query.turn !== undefined && rowTurn !== query.turn) { skip('other_turn'); continue; }
    const replay = copies.get(event.seq);
    if (!index && replay !== undefined) { skip('replayed_result'); continue; }
    let text = '';
    let fields: Omit<MessageRow, 'seq' | 'time' | 'text'>;
    if (tools && event.type === 'tool/call') {
      text = event.data.arguments;
      fields = { role: 'tool_call', call_id: event.data.callId, name: event.data.name };
    } else if (tools && event.type === 'tool/result') {
      const data = event.data;
      text = resultTextOf(data);
      fields = { role: 'tool_result', call_id: data.message.source?.callId, ...toolResultOutcome(data) };
    } else if (event.type === 'user/message' && event.data.source?.kind !== 'user') {
      if (!index) { skip('injected'); continue; }
      fields = { role: 'context', source: event.data.source?.kind, metadata_only: true };
    } else if (event.type === 'user/message' || (detail !== 'requests' && event.type === 'assistant/message')) {
      const message = event.type === 'user/message' ? event.data : event.data.message;
      const blocks = message.content.filter(block => block.type === 'text');
      text = blocks.map(block => block.text).join('');
      if (!index && !text.trim()) { skip('no_visible_text'); continue; }
      const other = message.content.length - blocks.length;
      fields = { role: event.type === 'user/message' ? 'user' : 'assistant',
        ...(other ? { non_text_blocks: other } : {}), ...(!text ? { metadata_only: true } : {}) };
    } else {
      if (!index) { skip('outside_view'); continue; }
      fields = { role: 'event', metadata_only: true };
    }
    if (messages.length >= maxItems) { limit = 'max_items'; break; }
    const chunk = textChunk(text, query.offset ?? 0, maxChars);
    if (chunk.text.length > remaining) { limit = 'text_budget'; break; }
    flush();
    remaining -= chunk.text.length;
    const step = asRecord(event.data)?.step;
    messages.push({
      seq: event.seq, time: new Date(event.time).toISOString(),
      ...(rowTurn === undefined ? {} : { turn: rowTurn }),
      ...(index ? { event_type: event.type } : {}),
      ...(typeof step === 'number' ? { step } : {}),
      ...(replay === undefined ? {} : { replay_of: replay }),
      ...fields, ...chunk,
    });
  }
  if (!limit) flush();
  if (query.seq !== undefined && !messages.length) throw new BridgeError('EVENT_NOT_FOUND', 'No event at this seq');
  const cursor = messages.at(-1)?.seq;
  return {
    messages,
    page: {
      view: detail, order: forward ? 'asc' : 'desc', has_more: !!limit, filtered,
      scanned: messages.length + Object.values(filtered).reduce((sum, count) => sum + count, 0),
      ...(limit ? { limited_by: limit } : {}),
      ...(!limit || cursor === undefined ? {} : forward ? { next_after_seq: cursor } : { next_before_seq: cursor }),
    },
  };
}

/** Observations only. Silence by itself cannot establish a stall or a timeout. */
export function activityOf(events: readonly SessionEvent[], span: TurnSpan | undefined, now: number) {
  const last = events.at(-1);
  if (!last) return undefined;
  const open = span !== undefined && span.reason === undefined;
  const pending = new Map<string, { seq: number; name: string }>();
  let step: number | undefined;
  if (open) {
    for (const event of events) {
      if (event.seq < span.startSeq) continue;
      const data = asRecord(event.data);
      if (data?.turn !== span.turn) continue;
      if (typeof data.step === 'number') step = data.step;
      if (event.type === 'tool/call') {
        pending.set(callKey(span.turn, event.data.step, event.data.callId), { seq: event.seq, name: event.data.name });
      } else if (event.type === 'tool/result') {
        pending.delete(callKey(span.turn, event.data.step, event.data.message.source?.callId));
      }
    }
  }
  return {
    last_event: last.type,
    ...(Number.isFinite(last.time) ? { since_event_ms: Math.max(0, now - last.time) } : {}),
    ...(open ? { open_turn: span.turn } : {}),
    ...(step === undefined ? {} : { step }),
    ...(pending.size ? { pending_tools: pending.size, oldest_pending_tool: pending.values().next().value } : {}),
  };
}

export function summarizeMessages(events: readonly SessionEvent[], maxItems: number, maxChars: number): MessageRow[] {
  return historyPage(events, maxItems, maxChars).messages;
}

/** Last event timestamp (ms) or undefined for an empty log. */
export function lastEventTime(events: readonly SessionEvent[]): string | undefined {
  const last = events[events.length - 1];
  if (last === undefined || !Number.isFinite(last.time)) return undefined;
  return new Date(last.time).toISOString();
}
