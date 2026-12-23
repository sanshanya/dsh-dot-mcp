/**
 * Bridge core: maps MCP operations onto the DSH capability seams. The bridge
 * never re-implements DSH — it drives ctx.agents / ctx.sessions /
 * ctx.sessionPersistence / ctx.sessionTitle / ctx.workspaceRegistry and
 * answers ctx.approval + ctx.userQuestions through their plugin seams.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentOptions, AgentSetup } from '@deepseek-ai/dsh-agent';
import type { ToolsService } from '@deepseek-ai/dsh-tools';
import { installModelSelection } from '@deepseek-ai/dsh-agent';
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  SessionId,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session';
import { inspectPersistedSession, persistedHeader, sessionEvents } from './session-persistence-compat.js';
import type { Workspace } from '@deepseek-ai/dsh-workspace';
import { liveValue, type ResolvedBridgeConfig } from './config.js';
import { compare, fingerprint, type Fingerprint } from './code-identity.js';
import type { BridgeLogger } from './log.js';
import { deriveStatus, isTerminalStatus, type BridgeStatus } from './status.js';
import {
  cachedTitle,
  deriveRowStatus,
  iso,
  pendingOf,
  sessionSummary,
  titleOf,
  truncate,
  type LoadedView,
  type SessionSummary,
} from './session-read.js';
export type { SessionSummary } from './session-read.js';
import {
  assistantTextForTurn,
  collectChangedFiles,
  lastEventTime,
  lastFailureBefore,
  lastTurnSpan,
  historyPage,
  latestTodos,
  foldSessionFacts,
  type HistoryQuery,
  type HistoryPage,
  activityOf,
  toolCallsForTurn,
  type MessageRow,
  type ToolCallInfo,
} from './session-facts.js';
import { RequestIdStore } from './request-id-store.js';
import { MessageReceiptStore, type MessageReceipt } from './message-receipts.js';
import {
  RequestFlights,
  RequestIdMap,
  fingerprintRequest,
  payloadDigest,
  REQUEST_ID_CAP,
  type RequestRecord,
} from './request-id.js';
import {
  mapGoalStartNative,
  nativeClear,
  nativeCreate,
  nativeEdit,
  nativeGet,
  nativeGoalWire,
  nativePause,
  nativeResume,
  titleFromGoal,
  type GoalStartResult,
  type NativeGoalWire,
  type GoalHostContext,
} from './goal-native.js';
import { WorkspaceConcurrencyGuard, WorkspaceOperationQueue } from './workspace-guard.js';
import { idempotencyKindFor } from './command-classify.js';
import { AskRelay, type WaitingState } from './ask-relay.js';
import { buildResultSchema, type ResultSchema } from './result-schema.js';
import { selectResultEvents } from './result-scope.js';
import {
  DEFAULT_SURFACE,
  TOOL_REPLACEMENTS,
  toolsForSurface,
  type Surface,
} from './shared/surface.js';
import { inspectCredentials, type CredentialStatus } from './credentials.js';
import { BRIDGE_NAME, BRIDGE_VERSION } from './version.js';
import { isPathInsideWorkspace, pathsEqual } from './paths.js';

import { BridgeError } from './errors.js';
export { BridgeError };


/** Stable fingerprint of the names a surface serves, for cache invalidation. */
function surfaceFingerprint(names: readonly string[]): string {
  return createHash('sha256').update(names.join('\n')).digest('hex').slice(0, 16);
}

export interface HealthReport {
  status: string;
  bridge: {
    name: string;
    version: string;
    protocol_version: string;
    schema_version: string;
    instance_id: string;
    started_at: string;
    build_time?: string;
    artifact_sha256?: string;
  };
  dsh: { version: string; source?: string; unknown_reason?: string };
  runtime: { pid: number; uptimeMs: number };
  sessions: { live: number; persisted: number | null; active: number };
  warnings?: string[];
  capabilities: {
    transports: string[];
    workspaceRegistry: boolean;
    sessionPersistence: boolean;
    agentPresets: boolean;
    userQuestions: boolean;
    approvals: boolean;
    /** True when `autoApproveEscalations` is on: escalations are granted, never parked. */
    autoApproveEscalations: boolean;
    workspaces: number;
    webSurface: boolean;
    goalSupervision: boolean;
  };
  /**
   * The surface this server instance was built for. `tools_sha256` is a hash of
   * the served names, so a client can tell "my cached list is stale" without
   * diffing names and without trusting a hand-maintained version integer.
   */
  /**
   * Whether the code this process loaded still matches the tree on disk, plus —
   * on `/status` only — the evidence behind that verdict.
   *
   * `current` means exactly one thing: every `.js` byte under `lib/` (browser
   * bundle included) hashed at load is still the byte on disk. It does NOT mean
   * the build succeeded, that a partial build did not happen, that peer
   * dependencies are current, or that the code is correct. `unknown` is the
   * answer whenever the scan could not run — never `current`.
   */
  code: {
    state: 'current' | 'stale' | 'unknown';
    files?: number;
    snapshot_at?: string;
    changed_total?: number;
    changed?: string[];
    stamp_matches?: boolean;
    reason?: string;
  };
  surface: {
    tier: Surface;
    tool_count: number;
    tools_sha256: string;
    tools: readonly string[];
    /** Names that exist only on the `full` surface → the core door that owns the verb. */
    replacements: Readonly<Record<string, string>>;
  };
}

export interface WorkspaceView {
  id: string;
  title: string;
  path: string;
  createdAt: string;
  updatedAt: string;
  sessionCount: number;
}

export interface SessionView {
  preset?: string;
  provider?: string;
  model?: string;
  session_id: string;
  title?: string;
  workspace?: string;
  status: BridgeStatus;
  created_at: string;
  updated_at?: string;
  agent?: { status: 'idle' | 'running'; inbox: { nextTurn: number; nextStep: number } };
  pending: { nextTurn: number; nextStep: number };
  waiting: WaitingState;
  messages: MessageRow[];
  page: HistoryPage['page'];
  warnings?: string[];
  last_turn?: { turn: number; reason?: string };
  todos?: { content: string; status: string }[];
  goal?: NativeGoalWire;
  /** Read snapshot markers: same-call freshness to pair with dsh_get_result. */
  snapshot: { observed_at: string; last_event_seq?: number };
}

function persistedReadError(sessionId: string, error: unknown): BridgeError {
  if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') {
    return new BridgeError('SESSION_NOT_FOUND', `session ${sessionId} is not live and has no persisted log`);
  }
  return new BridgeError('SESSION_READ_FAILED', `Could not read session ${sessionId}`, {
    cause: error instanceof Error ? error.name : 'unknown',
  });
}

interface MessageAccepted {
  session_id: string;
  accepted: boolean;
  request_id?: string;
  replayed?: boolean;
  receipt_storage?: 'memory' | 'disk';
}

interface StartGoalInput {
  workspace: string;
  goal: string;
  plan?: string;
  session_id?: string;
  request_id?: string;
  max_goal_rounds?: number;
  expected_revision?: number;
  workspace_lock_override?: boolean;
  read_only?: boolean;
}

export interface ResultView {
  session_id: string;
  status: BridgeStatus;
  turn: number;
  assistant_text: string;
  changed_files: string[];
  tool_calls: ToolCallInfo[];
  error?: { code: string; message: string };
  result_schema?: ResultSchema;
  warnings?: string[];
  /** Requested detail level; 'standard' is the historical behavior. */
  detail: 'summary' | 'standard' | 'full';
  /** Number of rows dropped by a budget, per field (0 = nothing omitted). */
  omitted_counts: { tool_calls: number; changed_files: number };
  /**
   * Per-field truncation marker — never truncate a JSON structure itself.
   * Every flag is recomputed from the FINAL object after the total-budget
   * ladder ran, so a flag can never disagree with `omitted_counts` (the 0.8.0
   * bug: 38 dropped tool calls reported as `tool_calls: false`).
   */
  truncated: {
    text: boolean;
    tool_calls: boolean;
    changed_files: boolean;
    /** An extra (total-payload) layer was applied, on top of the per-field ones. */
    total?: boolean;
    result_schema?: true;
    last_failure?: true;
    /** The skeleton alone exceeded the caller's ceiling; this is what we sent. */
    served_chars?: number;
    budget_chars?: number;
    over_budget?: true;
  };
  /** Read snapshot markers: same-call freshness for status/result pairs (P1-03). */
  snapshot: { observed_at: string; last_event_seq?: number };
  /** Newest non-completed terminal turn before this one (P0-03 failure trail). */
  last_failure?: { turn: number; seq: number; kind: string; code?: string; message?: string };
}

/** The CLI package.json is inside the host process tree, not our node_modules. */
function resolveDshVersion(): { version: string; source?: string; unknown_reason?: string } {
  const candidates = [process.argv[1], process.cwd(), fileURLToPath(import.meta.url)]
    .filter((entry): entry is string => typeof entry === 'string' && entry !== '')
    .map((entry) => dirname(entry));
  for (const root of candidates) {
    try {
      const probe = createRequire(join(root, 'probe.js'));
      const manifest = probe.resolve('@deepseek-ai/dsh/package.json');
      const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string };
      if (typeof parsed.version === 'string') return { version: parsed.version, source: manifest };
    } catch {
      // next candidate
    }
  }
  return { version: 'unknown', unknown_reason: 'the host CLI package (@deepseek-ai/dsh) is not resolvable from argv/cwd/module roots' };
}

/**
 * The build stamp, read ONCE at module evaluation.
 *
 * Reading it per health call is the 0.8.0 defect: the value described
 * `lib/buildmeta.json` on disk, so re-running the stamp script changed what a
 * running process claimed to be. The stamp is evidence about the build, not
 * about the running process; the running process is identified by `BOOT_CODE`.
 */
function readStamp(): { built_at?: string; artifact_sha256?: string; files?: number } {
  try {
    return JSON.parse(readFileSync(new URL('buildmeta.json', import.meta.url), 'utf8')) as {
      built_at?: string;
      artifact_sha256?: string;
      files?: number;
    };
  } catch {
    return {};
  }
}

const LIB_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Identity of the artifact this process captured when it loaded. Never
 * recomputed: it is the baseline `compare()` measures the tree against, and the
 * value a release publishes for others to assert.
 */
const BOOT_CODE: Fingerprint = fingerprint(LIB_DIR);
const BOOT_STAMP = readStamp();

const INSTANCE_ID = randomUUID();
const INSTANCE_STARTED_AT = new Date().toISOString();
const MCP_PROTOCOL_VERSION = '2024-11-05';
const WIRE_SCHEMA_VERSION = '0.8';

/** The bridge service. One instance per plugin activation. */
/**
 * Workspace claim policy, named instead of the old positional booleans:
 * `override` takes foreign locks (pauses the holder); `readOnly` claims
 * nothing (bridge-level audit classification only — never a native concept).
 */
interface LockPolicy {
  readonly override?: boolean;
  readonly readOnly?: boolean;
}

export class Bridge {
  private readonly ctx: Context;
  private readonly cfg: ResolvedBridgeConfig;
  private readonly log: BridgeLogger;
  /** Sessions created through this bridge (approval answering scope). */
  private readonly managed = new Set<string>();
  private readonly relays: AskRelay;
  private started = false;
  private readonly goalRequests = new RequestIdMap();
  private readonly savedGoals = new Set<string>();
  private readonly requestIdStore: RequestIdStore;
  private readonly receiptStore: MessageReceiptStore;
  /** dsh_send_message receipts (accepted only): restore + live appends. */
  private readonly messageReceipts = new Map<string, MessageReceipt>();
  private readonly savedReceipts = new Set<string>();

  private messageStorage(id: string): 'memory' | 'disk' {
    return this.savedReceipts.has(id) ? 'disk' : 'memory';
  }
  private readonly goalFlights = new RequestFlights<GoalStartResult>();
  private readonly messageFlights = new RequestFlights<MessageAccepted>();
  private readonly agentFlights = new RequestFlights<Agent>();
  private readonly workspaceOperations = new WorkspaceOperationQueue();
  /** Session -> exact goal generation; a hint never survives replacement work. */
  private readonly readOnlySessions = new Map<string, string>();

  readonly workspaceGuard = new WorkspaceConcurrencyGuard();

  constructor(ctx: Context, cfg: ResolvedBridgeConfig, log: BridgeLogger) {
    this.ctx = ctx;
    this.cfg = cfg;
    this.log = log;
    this.relays = new AskRelay({
      isManaged: (sessionId) => this.managed.has(sessionId),
      hostCanAnswer: () => this.hostCanAnswer(),
      autoApproveEscalations: () => liveValue(this.cfg.autoApproveEscalations) === true,
    }, log);

    const home = typeof cfg.dshHome === 'string' && cfg.dshHome !== '' ? cfg.dshHome : undefined;
    this.requestIdStore = new RequestIdStore(home, (message) => this.log.warn(message));
    const goals = this.requestIdStore.load();
    for (const [id, record] of goals) {
      this.savedGoals.add(id);
      if (record.fingerprint.startsWith('{')) record.fingerprint = payloadDigest(record.fingerprint);
    }
    this.goalRequests.restore(goals);
    this.receiptStore = new MessageReceiptStore(home, (message) => this.log.warn(message));
    for (const receipt of this.receiptStore.load().slice(-REQUEST_ID_CAP)) {
      if (receipt.payload_hash.startsWith('{')) receipt.payload_hash = payloadDigest(receipt.payload_hash);
      this.messageReceipts.set(receipt.request_id, receipt);
      this.savedReceipts.add(receipt.request_id);
    }
  }

  /** The fs shape lives in RequestIdStore; the map itself stays here. */
  private rememberRequestId(requestId: string, record: RequestRecord): void {
    this.goalRequests.set(requestId, record);
    const entries = this.goalRequests.entries();
    this.savedGoals.delete(requestId);
    if (this.requestIdStore.save(entries)) {
      this.savedGoals.clear();
      for (const [id] of entries) this.savedGoals.add(id);
    }
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  /** Register the approval answerer and the user-questions provider. */
  start(): void {
    if (this.started) return;
    this.started = true;
    // Scoped waterfalls are the only mode: approvals and questions defer to an
    // attached host client (hostCanAnswer) and the bridge answers only what
    // the host cannot. The legacy apiProxy mux mode and the tunnel control
    // plane were removed from this tree.
    // The relay plane owns both waterfalls (approvals + user questions) and
    // their parked state; the bridge owns the process lifecycle, so disposal
    // clears the relay here.
    this.relays.start(this.ctx);

    this.ctx.effect(() => () => {
      this.relays.clear();
    });
  }

  private adopt(sessionId: string): void {
    this.managed.add(sessionId);
  }

  /**
   * The plugin answers only when the host cannot. With a live Client event
   * stream every approval/question can be answered locally, so the bridge
   * steps aside with next(); with no client attached the gateway parks
   * forwarded waterfalls until one connects, and headless hosts have no
   * forwarder at all — in both cases nothing answers unless the bridge does.
   * The decision is made once per request at entry, so a request never has
   * two answerers: no answer race and no stale GUI card. Missing gateway
   * (headless profiles) reads as "no client": the bridge answers. This is the
   * relay's `hostCanAnswer` seam, so it stays next to the relay it serves.
   */
  private hostCanAnswer(): boolean {
    const gateway = this.ctx.get('typertGateway') as { hasLiveClient?: unknown } | undefined;
    return typeof gateway?.hasLiveClient === 'function'
      && (gateway.hasLiveClient as () => boolean).call(gateway) === true;
  }

  // ── model selection + composition (mirrors the web api-proxy) ─────────────

  private agentOptions(): AgentOptions {
    const defaults = this.ctx.get('agentDefaultModel');
    if (defaults !== undefined) {
      // Match the host: unselected sessions follow live defaults, including
      // reasoning effort. AgentModel owns persisted selection precedence.
      return {
        get provider() { return defaults.currentSelection().provider; },
        get model() { return defaults.currentSelection().model; },
        get reasoningEffort() { return defaults.currentSelection().reasoningEffort; },
      };
    }
    return { provider: 'deepseek-official', model: 'deepseek-flash' };
  }

  /** Compose the preset+selection setup used at agent creation/resume. */
  private async composeSetupFor(presetId: string | undefined): Promise<{
    agentPreset?: string;
    setup: AgentSetup;
  }> {
    const presets = this.ctx.get('agentPresets');
    if (presets === undefined) {
      return {
        setup: (agentCtx) => {
          installModelSelection(agentCtx);
        },
      };
    }
    const resolvedId = presetId ?? (await presets.resolve(undefined)).id;
    return {
      agentPreset: resolvedId,
      setup: async (agentCtx) => {
        installModelSelection(agentCtx);
        await presets.mount(agentCtx, resolvedId);
      },
    };
  }

  // ── session loading ───────────────────────────────────────────────────────

  private async loadView(sessionId: string): Promise<LoadedView> {
    const liveAgent = this.ctx.agents.get(SessionId(sessionId));
    if (liveAgent !== undefined) {
      return { agent: liveAgent, session: liveAgent.session, events: sessionEvents(liveAgent.session), header: liveAgent.session.header };
    }
    const persistence = this.ctx.get('sessionPersistence');
    if (persistence === undefined) {
      throw new BridgeError('SESSION_NOT_FOUND', `session ${sessionId} is not live and no session persistence is mounted`);
    }
    try {
      const inspected = await inspectPersistedSession(persistence, SessionId(sessionId));
      return { events: inspected.events, header: inspected.meta };
    } catch (error) {
      throw persistedReadError(sessionId, error);
    }
  }

  /** Coalesce cold loads even when callers use different request ids. */
  private async ensureAgent(sessionId: string): Promise<Agent> {
    const live = this.ctx.agents.get(SessionId(sessionId));
    if (live !== undefined) return live;
    const { value } = await this.agentFlights.run(sessionId, sessionId, () => this.resumeAgent(sessionId));
    return value;
  }

  /** Resolve a cold agent using the host's own persisted-session API. */
  private async resumeAgent(sessionId: string): Promise<Agent> {
    const live = this.ctx.agents.get(SessionId(sessionId));
    if (live !== undefined) return live;
    const persistence = this.ctx.get('sessionPersistence');
    if (persistence === undefined) {
      throw new BridgeError('SESSION_NOT_FOUND', `session ${sessionId} is not live and no session persistence is mounted`);
    }
    let inspected;
    try {
      inspected = await inspectPersistedSession(persistence, SessionId(sessionId));
    } catch (error) {
      throw persistedReadError(sessionId, error);
    }
    // Replay the official preset projection so a blank-session preset change
    // survives a cold resume, rather than using only the creation header.
    const presetId = inspected.events.reduce(agentPresetProjectionDefinition.apply,
      agentPresetProjectionDefinition.init(inspected.meta)) ?? undefined;
    const composition = await this.composeSetupFor(presetId);
    // Another host entry point may have loaded the session during disk I/O.
    const loaded = this.ctx.agents.get(SessionId(sessionId));
    if (loaded !== undefined) return loaded;
    const { agent } = await this.ctx.agents.resume({
      resumeSessionId: SessionId(sessionId),
      agentOptions: this.agentOptions(),
      setup: composition.setup,
    });
    return agent;
  }

  private workspaceOf(view: LoadedView, sessionId: string): string {
    const workspace = view.header.cwd;
    if (typeof workspace !== 'string' || workspace.trim() === '') {
      throw new BridgeError('WORKSPACE_NOT_FOUND', `session ${sessionId} has no workspace binding`);
    }
    return workspace;
  }

  /** No nested public mutators inside this queue: call their private bodies. */
  private async inSessionWorkspace<T>(
    sessionId: string,
    operation: (workspacePath: string) => Promise<T>,
  ): Promise<T> {
    const view = await this.loadView(sessionId);
    const workspace = this.workspaceOf(view, sessionId);
    return this.workspaceOperations.run(workspace, () => operation(workspace));
  }

  private assertSessionWorkspace(sessionId: string, actual: string | undefined, expected: string): void {
    if (actual === undefined || !pathsEqual(actual, expected)) {
      throw new BridgeError('WORKSPACE_MISMATCH',
        `session ${sessionId} belongs to "${actual ?? '(none)'}", not the requested workspace "${expected}"`);
    }
  }

  // ── workspace boundary ────────────────────────────────────────────────────

  get workspaceRegistrationEnabled(): boolean {
    return (this.cfg.workspaceRoots?.length ?? 0) > 0;
  }

  async addWorkspace(path: string) {
    const registry = this.ctx.get('workspaceRegistry');
    if (!registry) throw new BridgeError('WORKSPACE_REGISTRY_UNAVAILABLE', 'No workspace registry');
    if (!this.workspaceRegistrationEnabled) throw new BridgeError('WORKSPACE_NOT_ALLOWED', 'Registration is disabled');
    if (!isAbsolute(path)) throw new BridgeError('INVALID_ARGUMENT', 'Use an absolute directory path');
    const canonical = await realpath(path).catch(() => undefined);
    if (!canonical || !(await stat(canonical).catch(() => undefined))?.isDirectory()) {
      throw new BridgeError('INVALID_ARGUMENT', 'Expected an existing directory');
    }
    if (!this.cfg.workspaceRoots.some(root => isPathInsideWorkspace(canonical, root))) {
      throw new BridgeError('WORKSPACE_NOT_ALLOWED', 'Directory is outside the configured workspaceRoots');
    }
    const workspace = await registry.create(canonical);
    return { id: workspace.id, path: workspace.path, title: workspace.title };
  }

  async listWorkspaces(): Promise<WorkspaceView[]> {
    const registry = this.ctx.get('workspaceRegistry');
    if (registry === undefined) {
      throw new BridgeError('WORKSPACE_REGISTRY_UNAVAILABLE', 'no workspace registry is mounted in this profile');
    }
    return registry.list().map((workspace) => ({
      id: workspace.id,
      title: workspace.title,
      path: workspace.path,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
      sessionCount: workspace.sessionIds.length,
    }));
  }

  /**
   * Resolve a workspace reference (id, canonical path, or title) against the
   * REGISTERED workspace set only. Never auto-registers and never opens an
   * arbitrary path: an unregistered path is rejected.
   */
  async resolveWorkspace(input: string): Promise<Workspace> {
    const registry = this.ctx.get('workspaceRegistry');
    if (registry === undefined) {
      throw new BridgeError('WORKSPACE_REGISTRY_UNAVAILABLE', 'no workspace registry is mounted in this profile');
    }
    const all = registry.list();
    const byId = all.find((workspace) => workspace.id === input);
    if (byId !== undefined) return byId;
    const byPath = all.find((workspace) => pathsEqual(workspace.path, input));
    if (byPath !== undefined) return byPath;
    const byTitle = all.filter((workspace) => workspace.title === input);
    if (byTitle.length > 1) {
      throw new BridgeError('WORKSPACE_AMBIGUOUS', 'Several workspaces have this title. Pass an id or path.',
        { ids: byTitle.map(w => w.id) });
    }
    if (byTitle.length === 1) return byTitle[0];
    throw new BridgeError(
      'WORKSPACE_NOT_FOUND',
      `no registered workspace matches "${input}" (checked id, path and title); ` +
        'call dsh_list_workspaces to see the registered set — the bridge never registers a path on your behalf',
    );
  }

  // ── operations ────────────────────────────────────────────────────────────

  /**
   * `evidence: true` adds the diff (changed paths, counts, snapshot metadata) and
   * is served on `GET /status` only. The MCP tool gets the verdict alone: a
   * remote model cannot act on a file list, and every reader pays for it.
   */
  async health(surface: Surface = DEFAULT_SURFACE, options: { evidence?: boolean } = {}): Promise<HealthReport> {
    const agents = this.ctx.agents.list();
    let persisted: number | null = null;
    const warnings: string[] = [];
    try {
      persisted = (await this.ctx.get('sessionPersistence')?.list())?.length ?? null;
    } catch {
      warnings.push('SESSION_LIST_FAILED');
    }
    const workspaces = this.ctx.get('workspaceRegistry')?.list() ?? [];
    const names = toolsForSurface(surface, this.workspaceRegistrationEnabled);
    const dsh = resolveDshVersion();
    const freshness = compare(LIB_DIR, BOOT_CODE);
    return {
      status: 'ok',
      ...(warnings.length ? { warnings } : {}),
      bridge: {
        name: BRIDGE_NAME,
        version: BRIDGE_VERSION,
        protocol_version: MCP_PROTOCOL_VERSION,
        schema_version: WIRE_SCHEMA_VERSION,
        instance_id: INSTANCE_ID,
        started_at: INSTANCE_STARTED_AT,
        ...(BOOT_STAMP.built_at === undefined ? {} : { build_time: BOOT_STAMP.built_at }),
        // The identity of the code THIS process is running, not of the tree on
        // disk. Absent when the snapshot could not be taken.
        ...(BOOT_CODE.sha256 === undefined ? {} : { artifact_sha256: BOOT_CODE.sha256 }),
      },
      dsh,
      runtime: { pid: process.pid, uptimeMs: Math.round(process.uptime() * 1000) },
      sessions: {
        live: agents.length,
        persisted,
        active: agents.filter((agent) => agent.status === 'running').length,
      },
      capabilities: {
        transports: this.cfg.transport === 'stdio' ? ['stdio'] : ['streamable-http'],
        workspaceRegistry: this.ctx.get('workspaceRegistry') !== undefined,
        sessionPersistence: this.ctx.get('sessionPersistence') !== undefined,
        agentPresets: this.ctx.get('agentPresets') !== undefined,
        userQuestions: this.relays.questionsReady,
        approvals: this.relays.approvalsReady,
        autoApproveEscalations: liveValue(this.cfg.autoApproveEscalations) === true,
        workspaces: workspaces.length,
        // DSH 0.2.1-rc.2 renamed the web-surface marker service from
        // `webRuntime` to `webApp`; accept either so health stays honest on
        // whichever host generation boots us.
        webSurface: this.ctx.get('webApp') !== undefined || this.ctx.get('webRuntime') !== undefined,
        goalSupervision: true,
      },
      surface: {
        tier: surface,
        tool_count: names.length,
        tools_sha256: surfaceFingerprint(names),
        tools: names,
        replacements: TOOL_REPLACEMENTS,
      },
      code: {
        state: freshness.state,
        ...(options.evidence !== true
          ? {}
          : {
              files: BOOT_CODE.files,
              snapshot_at: INSTANCE_STARTED_AT,
              changed_total: freshness.changedTotal,
              changed: freshness.changed,
              // Answers "did the build finish and does the stamp describe this
              // tree" — a different question from "is this process current", so
              // it is evidence, never the verdict.
              stamp_matches: BOOT_STAMP.artifact_sha256 !== undefined
                && BOOT_STAMP.artifact_sha256 === BOOT_CODE.sha256,
            }),
        ...(freshness.reason === undefined ? {} : { reason: freshness.reason }),
      },
    };
  }

  // ── native DSH tools (0.3 root registry) ────────────────────────────────

  private toolsService(): ToolsService {
    const tools = this.ctx.get('tools') as ToolsService | undefined;
    if (tools === undefined) {
      throw new BridgeError('TOOLS_UNAVAILABLE', 'no tool registry is mounted in this profile');
    }
    return tools;
  }

  private liveAgentFor(sessionId: string): Agent {
    const agent = this.ctx.agents.get(SessionId(sessionId));
    if (agent === undefined) {
      throw new BridgeError('SESSION_NOT_LIVE',
        `session ${sessionId} is not live; native tools are enumerated for a live agent (use dsh_create_session or dsh_send_message first)`);
    }
    return agent;
  }

  /**
   * The entries of the tool root this session's Agent selects.
   *
   * 0.3 replaced the unscoped `resolve()/schemas()` pair with `getAll(scope)`:
   * a preset, an execution host or a per-agent root can show a different set
   * than the unscoped registry, so the agent is ALWAYS passed. Reading the
   * unscoped registry would list tools this session cannot call.
   */
  async listNativeTools(sessionId: string): Promise<{
    session_id: string;
    count: number;
    tools: { name: string; description: string; parameters: Record<string, unknown>; defer_loading?: true }[];
  }> {
    const tools = this.toolsService();
    const agent = this.liveAgentFor(sessionId);
    let entries: ReturnType<ToolsService['getAll']>;
    try {
      entries = tools.getAll(agent);
    } catch (error) {
      throw new BridgeError('TOOLS_UNAVAILABLE', error instanceof Error ? error.message : String(error));
    }
    return {
      session_id: sessionId,
      count: entries.length,
      tools: entries.map(({ name, description, parameters, deferLoading }) => ({
        name,
        description,
        parameters,
        ...(deferLoading === true ? { defer_loading: true as const } : {}),
      })),
    };
  }

  /**
   * Run one native DSH tool through the host's own executor: pre-execute
   * policy, approval, guards and output validation all apply unchanged. A
   * `no` permission decision or a parked approval that the client rejects comes
   * back as an ordinary tool failure in `error`, never as a bridge exception.
   */
  async callNativeTool(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{
    session_id: string;
    name: string;
    is_error: boolean;
    content?: unknown[];
    value?: unknown;
    error?: unknown;
    concluded: boolean;
  }> {
    const tools = this.toolsService();
    const agent = this.liveAgentFor(sessionId);
    const call = {
      type: 'tool-call' as const,
      id: randomUUID() as unknown as Parameters<ToolsService['execute']>[0]['calls'][number]['id'],
      name,
      arguments: JSON.stringify(args),
    };
    let batch;
    try {
      batch = await tools.execute({
        calls: [call],
        agent,
        signal: new AbortController().signal,
      });
    } catch (error) {
      throw new BridgeError('TOOL_EXECUTION_FAILED', error instanceof Error ? error.message : String(error));
    }
    if (batch.results.length !== 1 || batch.results[0]?.callId !== call.id || typeof batch.results[0].result?.isError !== 'boolean') {
      throw new BridgeError('TOOL_RESULT_MISSING', 'No unambiguous result for this call. Check effects before retrying.', { call_id: call.id });
    }
    const outcome = batch.results[0].result as
      | { isError: false; value?: unknown; content?: unknown[] }
      | { isError: true; error?: unknown; content?: unknown[] };
    return {
      session_id: sessionId,
      name,
      is_error: outcome.isError,
      content: outcome.content ?? [],
      ...(outcome.isError ? { error: outcome.error ?? null } : { value: outcome.value ?? null }),
      concluded: batch.concluded === true,
    };
  }

  /** Expensive catalogs are opt-in. One unavailable provider cannot hide the rest. */
  async sessionOptions() {
    const presets = this.ctx.get('agentPresets');
    const llm = this.ctx.get('llm');
    const routes = !llm ? [] : await Promise.all(llm.listProviders().map(async ({ id }) => {
      try {
        const models = await llm.listModels(id);
        return { provider: id, models: models.map(m => m.id) };
      } catch {
        return { provider: id, unavailable: true };
      }
    }));
    const { provider, model } = this.agentOptions();
    const catalog = await presets?.list() ?? [];
    const broken = catalog.filter(p => p.broken !== undefined).map(p => p.id);
    return {
      ...(broken.length ? { unavailable_presets: broken } : {}),
      ...(!presets ? { presets_unavailable: true } : {}),
      ...(!llm ? { routes_unavailable: true } : {}),
      defaults: { preset: presets?.defaultId, provider, model },
      presets: catalog.filter(p => p.broken === undefined).map(p => p.id),
      routes,
    };
  }

  async createSession(
    workspaceInput: string,
    title?: string,
    initialMessage?: string,
    options: { preset?: string; provider?: string; model?: string } = {},
  ): Promise<SessionView> {
    const workspace = await this.resolveWorkspace(workspaceInput);
    const { preset, provider, model } = options;
    if (preset !== undefined) {
      const resolved = await this.ctx.get('agentPresets')?.resolve(preset).catch(() => undefined);
      if (!resolved || resolved.broken !== undefined) throw new BridgeError('INVALID_ARGUMENT', 'Unknown or unavailable preset');
    }
    let route: { provider: string; model: string } | undefined;
    if (provider !== undefined || model !== undefined) {
      if (!provider || !model) throw new BridgeError('INVALID_ARGUMENT', 'Pass provider and model together');
      const llm = this.ctx.get('llm');
      if (!llm || !await llm.isModelInCatalog(provider, model)) {
        throw new BridgeError('INVALID_ARGUMENT', 'Unknown provider/model pair');
      }
      route = { provider, model };
    }
    return this.workspaceOperations.run(workspace.path, () =>
      this.createSessionInWorkspace(workspace, title, initialMessage, preset, route));
  }

  private async createSessionInWorkspace(
    workspace: Workspace,
    title?: string,
    initialMessage?: string,
    preset?: string,
    route?: { provider: string; model: string },
  ): Promise<SessionView> {
    if (initialMessage !== undefined && !initialMessage.trim()) throw new BridgeError('INVALID_ARGUMENT', 'initial_message must contain text');
    if (title !== undefined && !title.trim()) throw new BridgeError('INVALID_ARGUMENT', 'title must contain text');
    const startsTurn = initialMessage !== undefined;
    const warnings: string[] = [];
    if (startsTurn) this.assertMutableWorkspaceAvailable(workspace.path, undefined, {});
    const sessionId = `session-${randomUUID()}`;
    if (startsTurn) await this.takeWorkspaceLock(workspace.path, sessionId, {});
    return this.runReleasingLock(sessionId, 'on-error', async () => {
      const composition = await this.composeSetupFor(preset);
      let agent: Agent;
      try {
        const handle = await this.ctx.agents.create({
          sessionId: SessionId(sessionId),
          agentOptions: this.agentOptions(),
          meta: {
            cwd: workspace.path,
            ...(composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset }),
          },
          setup: composition.setup,
        });
        agent = handle.agent;
      } catch (error) {
        throw new BridgeError('SESSION_CREATE_FAILED',
          `failed to create DSH session in workspace "${workspace.title}": ${error instanceof Error ? error.message : String(error)}`);
      }
      this.adopt(sessionId);
      try {
        await workspace.attachSession(SessionId(sessionId));
      } catch (error) {
        warnings.push('WORKSPACE_ATTACH_FAILED');
        this.log.warn(`session ${sessionId} could not attach to workspace ${workspace.id}: ${String(error)}`);
      }
      if (title !== undefined && title !== '') {
        try {
          if (!this.ctx.sessionTitle) warnings.push('TITLE_SERVICE_UNAVAILABLE');
          else await this.ctx.sessionTitle.rename(agent.session, title);
        } catch (error) {
          warnings.push('TITLE_REJECTED');
          this.log.warn(`session ${sessionId} title rejected: ${String(error)}`);
        }
      }
      let stage = 'model_selection';
      try {
        if (route) agent.model.select(route);
        if (startsTurn) {
          stage = 'workspace_check';
          this.assertMutableWorkspaceAvailable(workspace.path, sessionId, {});
          stage = 'dispatch';
          agent.followup(createUserMessage({
            content: [{ type: 'text', text: initialMessage }],
            source: { kind: 'user' },
          }));
        }
        stage = 'snapshot';
        const created = await this.viewOf(agent);
        return { ...created, ...(warnings.length ? { warnings } : {}), ...(composition.agentPreset ? { preset: composition.agentPreset } : {}), ...route };
      } catch (error) {
        throw new BridgeError('SESSION_PARTIAL', 'Session created. Inspect it before retrying.', {
          session_id: sessionId, stage, warnings,
          initial_message: !startsTurn || stage === 'workspace_check' || stage === 'model_selection'
            ? 'not_sent' : stage === 'dispatch' ? 'unknown' : 'sent',
          ...(error instanceof BridgeError ? { cause: error.code, ...error.details } : {}),
        });
      }
    });
  }

  async sendMessage(
    sessionId: string,
    message: string,
    requestId?: string,
    mode: 'queue' | 'steer' | 'interrupt' = 'queue',
  ): Promise<MessageAccepted> {
    if (message.trim() === '') throw new BridgeError('EMPTY_MESSAGE', 'message must not be empty');
    const useKey = requestId !== undefined && requestId !== '';
    const fingerprint = payloadDigest(JSON.stringify({ session_id: sessionId, message, mode }));
    const { value, shared } = await this.messageFlights.run(requestId, fingerprint, async () => {
      if (useKey) {
        const existing = this.messageReceipts.get(requestId);
        if (existing !== undefined) {
          if (existing.payload_hash !== fingerprint) {
            throw new BridgeError('IDEMPOTENCY_CONFLICT',
              `request_id "${requestId}" was already used with a different dispatch; the original receipt remains the authoritative acceptance`);
          }
          return { session_id: existing.session_id, accepted: true, request_id: requestId, replayed: true, receipt_storage: this.messageStorage(requestId) };
        }
      }
      return this.inSessionWorkspace(sessionId, async (workspacePath) => {
        // All ordinary messages are potentially mutating, even on a session
        // whose earlier goal carried a read_only concurrency hint.
        await this.takeWorkspaceLock(workspacePath, sessionId, {});
        // 'on-error': a successful followup returns before the agent can be
        // proven active — releasing there would drop the seat early.
        return this.runReleasingLock(sessionId, 'on-error', async () => {
          this.adopt(sessionId);
          const agent = await this.ensureAgent(sessionId);
          this.assertSessionWorkspace(sessionId, agent.session.header.cwd, workspacePath);
          this.assertMutableWorkspaceAvailable(workspacePath, sessionId, {});
          const userMessage = createUserMessage({
            content: [{ type: 'text', text: message }],
            source: { kind: 'user' },
          });
          if (mode === 'steer') {
            // Next step boundary mid-turn; on an idle agent the host opens a turn.
            agent.steer(userMessage);
          } else if (mode === 'interrupt') {
            // Abort first (the host reclassifies this waking input to next-turn
            // and latches it until the aborted activity converges), keep queued
            // work, then follow up so the new turn carries this message.
            agent.cancel({ kind: 'user' }, { keepInbox: true });
            agent.followup(userMessage);
          } else {
            agent.followup(userMessage);
          }
          if (useKey) {
            if (this.messageReceipts.size >= REQUEST_ID_CAP) {
              const oldest = this.messageReceipts.keys().next().value!;
              this.messageReceipts.delete(oldest);
              this.savedReceipts.delete(oldest);
            }
            this.messageReceipts.set(requestId, {
              request_id: requestId,
              session_id: sessionId,
              payload_hash: fingerprint,
              mode,
              accepted_at: new Date().toISOString(),
            });
            const saved = this.receiptStore.save([...this.messageReceipts.values()]);
            if (saved) {
              this.savedReceipts.clear();
              for (const row of saved) this.savedReceipts.add(row.request_id);
            }
          }
          return { session_id: sessionId, accepted: true, ...(useKey ? { request_id: requestId, receipt_storage: this.messageStorage(requestId) } : {}) };
        });
      });
    });
    return shared ? { ...value, replayed: true } : value;
  }

  /**
   * Query the persisted delivery receipt of a dsh_send_message request_id.
   * States: accepted (receipt found, payload hash echoes) or REQUEST_NOT_FOUND
   * (never accepted — or evicted from the ≤256-row retention window).
   */
  messageStatus(sessionId: string, requestId: string): {
    state: 'accepted';
    session_id: string;
    request_id: string;
    mode?: 'queue' | 'steer' | 'interrupt';
    payload_hash: string;
    receipt_storage: 'memory' | 'disk';
    accepted_at?: string;
  } {
    const receipt = this.messageReceipts.get(requestId);
    if (receipt?.session_id !== sessionId) {
      throw new BridgeError('REQUEST_NOT_FOUND',
        `request_id "${requestId}" has no accepted receipt for session ${sessionId} (never accepted, or evicted from the 256-row retention window)`);
    }
    return {
      state: 'accepted',
      session_id: sessionId,
      request_id: requestId,
      payload_hash: receipt.payload_hash,
      receipt_storage: this.messageStorage(requestId),
      mode: receipt.mode,
      accepted_at: receipt.accepted_at,
    };
  }

  async cancelTask(sessionId: string): Promise<{ session_id: string; cancelled: boolean; external_jobs_may_run: true }> {
    const agent = this.ctx.agents.get(SessionId(sessionId));
    if (agent === undefined) {
      throw new BridgeError('SESSION_NOT_LIVE', `session ${sessionId} is not loaded; only live sessions can be cancelled`);
    }
    agent.cancel({ kind: 'user' });
    // Cancellation stops the agent; processes it spawned are outside our reach
    // and may still run. Resource cleanup is its own question (P1-06).
    return { session_id: sessionId, cancelled: true, external_jobs_may_run: true };
  }

  // ── relay facade ──────────────────────────────────────────────────────────
  // The relay plane (ask-relay.ts) owns the parked asks and the decision
  // rules; these two are the MCP verbs' entry points, forwarded verbatim.

  /** dsh_approve: decide one parked approval. */
  approve(sessionId: string, approvalId: string, decision: 'approve' | 'reject') {
    return this.relays.approve(sessionId, approvalId, decision);
  }

  /** dsh_answer_question: answer one answerable question of a parked ask. */
  answerQuestion(questionId: string, sessionId: string | undefined, answer: { selected: string[]; custom?: string }) {
    return this.relays.answerQuestion(questionId, sessionId, answer);
  }

  /**
   * The request_id replay gate the goal verbs share (start_goal / update_goal;
   * each caller fingerprints its own argument shape). Three rules, one home:
   * no id → no dedupe; same id + same fingerprint → return the recorded goal
   * as a replay; same id + different arguments → hard conflict. Two hand-copied
   * blocks had already drifted apart in wording before this extraction.
   * @param requestId - caller-supplied idempotency key, optional.
   * @param fingerprint - the caller's argument fingerprint for this verb.
   * @param verb - wire verb name, used in the conflict message only.
   * @returns the replayed result, or undefined when the call must proceed.
   */
  private async replayGoalRequest(
    requestId: string | undefined,
    fingerprint: string,
    verb: string,
    workspacePath: string,
  ): Promise<GoalStartResult | undefined> {
    if (requestId === undefined || requestId === '') return undefined;
    const existing = this.goalRequests.get(requestId);
    if (existing === undefined) return undefined;
    if (existing.fingerprint !== fingerprint) {
      throw new BridgeError('REQUEST_ID_CONFLICT',
        `request_id "${requestId}" was already used with different ${verb} arguments`);
    }
    const view = await this.loadView(existing.sessionId);
    this.assertSessionWorkspace(existing.sessionId, view.header.cwd, workspacePath);
    // Restore the recorded session, never fall through to a new create merely
    // because nativeGet cannot read an unloaded agent. Loading does NOT re-arm.
    // Replay takes NO workspace lock and never takes over: its goal-id/CAS
    // validation is read-only and must not cancel a foreign writer even when
    // it ultimately rejects the replay.
    try {
      this.adopt(existing.sessionId);
      await this.ensureAgent(existing.sessionId);
      const current = nativeGet(this.goalHost(), existing.sessionId);
      if (current === undefined) {
        throw new BridgeError('GOAL_NOT_FOUND', `request_id "${requestId}" was already accepted, but its goal was cleared; use a new request_id for new work`);
      }
      if (existing.goalId !== undefined && existing.goalId !== current.id) {
        throw new BridgeError('REQUEST_ID_STALE', `request_id "${requestId}" belongs to a replaced goal; use a new request_id for new work`);
      }
      return await this.mapStartNative(existing.sessionId, nativeGoalWire(existing.sessionId, current), {
        existing_goal_reused: true,
        revision_unchanged: true,
      });
    } finally {
      this.releaseUnusedWorkspaceLock(existing.sessionId);
    }
  }

  private statusOf(sessionId: string, view: LoadedView, waiting = this.relays.waitingFor(sessionId, view.events)): BridgeStatus {
    return deriveRowStatus({
      ...(view.agent === undefined ? {} : { agent: view.agent }),
      events: view.events,
      pendingApprovals: waiting.approvals.length,
      pendingQuestions: waiting.questions.length,
    });
  }

  private async viewOf(agent: Agent): Promise<SessionView> {
    return this.getSession(agent.id, liveValue(this.cfg.sessionMaxItems), liveValue(this.cfg.sessionMaxChars));
  }

  async getSession(sessionId: string, maxItems?: number, maxChars?: number): Promise<SessionView> {
    const view = await this.loadView(sessionId);
    const items = maxItems ?? liveValue(this.cfg.sessionMaxItems);
    const chars = maxChars ?? liveValue(this.cfg.sessionMaxChars);
    const pending = pendingOf(view.agent, view.events);
    const waiting = this.relays.waitingFor(sessionId, view.events);
    const status = this.statusOf(sessionId, view, waiting);
    const title = titleOf(view, this.ctx.sessionTitle);
    const span = lastTurnSpan(view.events);
    return {
      session_id: sessionId,
      ...(title === undefined ? {} : { title }),
      ...(view.header.cwd === undefined ? {} : { workspace: view.header.cwd }),
      status,
      created_at: iso(view.header.createdAt),
      updated_at: view.agent !== undefined ? lastEventTime(view.events) : undefined,
      ...(view.agent === undefined
        ? {}
        : { agent: { status: view.agent.status, inbox: { nextTurn: pending.nextTurn, nextStep: pending.nextStep } } }),
      pending,
      waiting,
      ...historyPage(view.events, items, chars),
      ...(span === undefined ? {} : { last_turn: { turn: span.turn, ...(span.reason === undefined ? {} : { reason: span.reason.kind }) } }),
      ...this.sessionExtras(sessionId, view.events),
      snapshot: {
        observed_at: new Date().toISOString(),
        ...(view.events.at(-1) === undefined ? {} : { last_event_seq: view.events.at(-1)!.seq }),
      },
    };
  }

  async listSessions(options: {
    limit?: number;
    offset?: number;
    workspace?: string;
    /** Case-insensitive substring match on the title (P1-02). */
    query?: string;
    /** Exact title equality (P1-02). */
    title_exact?: string;
    /** 'live' = in-process agent attached; 'persisted' = cold only (P1-02). */
    state?: 'live' | 'persisted' | 'all';
    /** ISO timestamp: only rows with a KNOWN updated_at at or after it (P1-02). */
    updated_after?: string;
  }, unavailable: { title?: number; updated_at?: number; workspace?: number; persistence?: boolean } = {}): Promise<SessionSummary[]> {
    const persistence = this.ctx.get('sessionPersistence');
    if (!persistence) unavailable.persistence = true;
    const persisted = persistence === undefined ? [] : await persistence.list();
    const live = this.ctx.sessions.list();
    const byId = new Map<string, SessionHeader>();
    for (const row of persisted) {
      const header = persistedHeader(row);
      byId.set(header.id, header);
    }
    for (const session of live) byId.set(session.id, session.header);
    let rows = [...byId.values()];
    if (options.workspace !== undefined && options.workspace !== '') {
      const workspace = await this.resolveWorkspace(options.workspace);
      const missing = rows.filter(h => h.cwd === undefined).length;
      if (missing) unavailable.workspace = missing;
      rows = rows.filter((header) => header.cwd !== undefined && pathsEqual(header.cwd, workspace.path));
    }
    if (options.state === 'live') rows = rows.filter((header) => this.ctx.agents.get(header.id) !== undefined);
    if (options.state === 'persisted') rows = rows.filter((header) => this.ctx.agents.get(header.id) === undefined);
    rows.sort((a, b) => b.createdAt - a.createdAt);
    // Title/recency filters force assembling every candidate row; without them
    // only the page is assembled (cold rows read the cheap title cache).
    const needsRowFilters = options.query !== undefined || options.title_exact !== undefined || options.updated_after !== undefined;
    const offset = Math.max(options.offset ?? 0, 0);
    // The wire accepts 100 rows and probes one extra for has_more.
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 101);
    const candidates = needsRowFilters ? rows : rows.slice(offset, offset + limit);
    const cache = this.ctx.get('sessionProjectionCache');
    const assembled: SessionSummary[] = [];
    for (const header of candidates) {
      const agent = this.ctx.agents.get(header.id);
      if (agent === undefined) {
        assembled.push(sessionSummary({ header, title: cachedTitle(cache, header) }));
        continue;
      }
      const events = sessionEvents(agent.session);
      const waiting = this.relays.waitingFor(header.id, events);
      assembled.push(sessionSummary({
        header,
        title: titleOf({ session: agent.session, events }, this.ctx.sessionTitle),
        status: deriveRowStatus({
          agent,
          events,
          pendingApprovals: waiting.approvals.length,
          pendingQuestions: waiting.questions.length,
        }),
        updatedAt: lastEventTime(events),
        live: true,
      }));
    }
    if (options.query !== undefined || options.title_exact !== undefined) {
      const missing = assembled.filter(row => row.title === undefined).length;
      if (missing) unavailable.title = missing;
    }
    if (options.updated_after !== undefined) {
      const missing = assembled.filter(row => row.updated_at === null).length;
      if (missing) unavailable.updated_at = missing;
    }
    let filtered = assembled;
    if (options.query !== undefined) {
      const needle = options.query.toLowerCase();
      filtered = filtered.filter((row) => row.title !== undefined && row.title.toLowerCase().includes(needle));
    }
    if (options.title_exact !== undefined) {
      filtered = filtered.filter((row) => row.title === options.title_exact);
    }
    if (options.updated_after !== undefined) {
      const stamp = Date.parse(options.updated_after);
      if (Number.isNaN(stamp)) throw new BridgeError('INVALID_ARGUMENT', `updated_after must be an ISO timestamp, got ${options.updated_after}`);
      // Rows with updated_at null are excluded — "unknown" must never sneak
      // through as "recent" (P1-02 freshness discipline).
      filtered = filtered.filter((row) => row.updated_at !== null && Date.parse(row.updated_at) >= stamp);
    }
    return needsRowFilters ? filtered.slice(offset, offset + limit) : filtered;
  }

  /**
   * Total-payload budget (P1: a supervisor's `max_chars=800` must not be met
   * by ~49k of sections).
   *
   * Measured on the text the client actually receives — the pretty-printed
   * block `mcp-result.ts` serializes. The 0.8.0 version measured the COMPACT
   * form, which understated the payload by ~40% and is why a 1,000-char ceiling
   * shipped 1,884 chars: the budget was never violated, it was measured against
   * the wrong string.
   *
   * The ladder drops the cheapest information first and re-measures after every
   * rung; omission counts and truncation flags are recomputed from the final
   * object rather than carried over from the pre-ladder one.
   */
  private enforceTotalBudget(view: ResultView, budget: number): ResultView {
    const served = (): number => JSON.stringify(view, null, 2).length;
    const over = (): boolean => served() > budget;
    if (!over()) return view;
    // getResult hands us a new projection. Account for each marker BEFORE
    // measuring the next rung, including digit changes in omission counts.
    const flags = view.truncated;
    const omitted = view.omitted_counts;
    flags.total = true;
    const reduceCalls = (count: number): void => {
      omitted.tool_calls += view.tool_calls.length - count;
      flags.tool_calls = true;
      view.tool_calls = view.tool_calls.slice(0, count);
    };
    const reduceFiles = (count: number): void => {
      omitted.changed_files += view.changed_files.length - count;
      flags.changed_files = true;
      view.changed_files = view.changed_files.slice(0, count);
    };
    if (view.result_schema !== undefined) {
      delete view.result_schema;
      flags.result_schema = true;
    }
    if (over() && view.tool_calls.some(call => call.arguments.length > 1)) {
      view.tool_calls = view.tool_calls.map(call => ({ ...call, arguments: '…' }));
      flags.tool_calls = true;
    }
    if (over() && view.changed_files.length > 5) reduceFiles(5);
    if (over() && view.tool_calls.length > 3) reduceCalls(3);
    if (over() && view.assistant_text.length > 200) {
      flags.text = true;
      view.assistant_text = truncate(view.assistant_text, 200);
    }
    if (over() && view.assistant_text) {
      flags.text = true;
      view.assistant_text = '';
    }
    if (over() && view.changed_files.length) reduceFiles(0);
    if (over() && view.tool_calls.length) reduceCalls(0);
    if (over() && view.last_failure !== undefined) {
      delete view.last_failure;
      flags.last_failure = true;
    }
    if (over()) {
      flags.over_budget = true;
      flags.budget_chars = budget;
      flags.served_chars = 0;
      // The length field includes its own digits in the serialized response.
      while (flags.served_chars !== served()) flags.served_chars = served();
    }
    return view;
  }

  private turnView(view: LoadedView, turn: number): LoadedView {
    const start = view.events.findIndex(e => e.type === 'turn/start' && e.data.turn === turn);
    if (start < 0) throw new BridgeError('TURN_NOT_FOUND', `No turn ${turn} in this session`);
    let end = start + 1;
    for (; end < view.events.length; end++) {
      const event = view.events[end];
      if (event.type === 'turn/start') throw new BridgeError('TURN_INCOMPLETE', `Turn ${turn} has no end event`);
      if (event.type === 'turn/end' && event.data.turn === turn) { end++; break; }
    }
    return { ...view, events: view.events.slice(start, end) };
  }

  async getResult(
    sessionId: string, maxChars?: number, detail: 'summary' | 'standard' | 'full' = 'standard',
    totalMaxChars?: number, turn?: number,
  ): Promise<ResultView> {
    const snapshot = await this.loadView(sessionId);
    // An explicitly selected turn owns its status, files and structured
    // evidence. Never borrow the current goal, inbox or a later turn's work.
    const view = turn === undefined ? snapshot : this.turnView(snapshot, turn);
    const span = lastTurnSpan(view.events);
    if (span === undefined) {
      throw new BridgeError('NO_RESULT_YET', `session ${sessionId} has no turn yet; send a message first`);
    }
    const chars = maxChars ?? liveValue(this.cfg.resultMaxChars);
    const items = liveValue(this.cfg.resultMaxItems);
    const text = assistantTextForTurn(view.events, span.turn);
    const status = turn === undefined || span.reason === undefined
      ? this.statusOf(sessionId, view)
      : deriveStatus({ events: view.events, pendingApprovals: 0, pendingQuestions: 0 });
    const error = span.reason !== undefined && span.reason.kind === 'error'
      ? { code: span.reason.error.code, message: span.reason.error.message }
      : undefined;
    // Per-field budgets (P1-01): max_chars bounded only the assistant text; the
    // tool call tail and file list got their own ceilings and omission counts.
    // One total, two views: `rawCalls` is the capped list, `totalCalls` the real
    // one. Omission counts and truncation flags both derive from these, so
    // "38 dropped but tool_calls:false" cannot happen again.
    const allCalls = toolCallsForTurn(view.events, span.turn, Number.POSITIVE_INFINITY);
    const totalCalls = allCalls.length;
    const rawCalls = allCalls.slice(-(detail === 'summary' ? 10 : items));
    const allFiles = collectChangedFiles(view.events, span.turn);
    const fileLimit = detail === 'summary' ? 5 : detail === 'full' ? Number.POSITIVE_INFINITY : 200;
    const calls = detail === 'full'
      ? rawCalls
      : rawCalls.map((call) => {
        if (detail === 'summary') return { ...call, arguments: '…' };
        return { ...call, arguments: truncate(call.arguments, 500) };
      });
    const files = allFiles.slice(0, fileLimit);
    const lastFailure = lastFailureBefore(snapshot.events, span.turn);
    // Keep the raw last-turn view and structured summary on one event snapshot.
    let resultSchema: ResultSchema | undefined;
    if (detail !== 'summary') {
      try {
        resultSchema = this.structuredResultOf(sessionId, view, turn === undefined ? undefined : { turn, status });
      } catch (error) {
        this.log.warn(`structured result unavailable for ${sessionId}: ${String(error)}`);
      }
    }
    const built: ResultView = {
      session_id: sessionId,
      status,
      turn: span.turn,
      assistant_text: truncate(text, chars),
      changed_files: files,
      tool_calls: calls,
      detail,
      omitted_counts: {
        tool_calls: Math.max(0, totalCalls - calls.length),
        changed_files: allFiles.length - files.length,
      },
      truncated: {
        text: text.length > chars,
        // `rawCalls` was already capped, so comparing it to `calls` could never
        // see the drop that `omitted_counts` was reporting. Compare the REAL
        // total instead — the two fields must agree.
        tool_calls: totalCalls > calls.length
          || rawCalls.some((call) => call.arguments.length > 500 && detail === 'standard')
          || (detail === 'summary' && rawCalls.some((call) => call.arguments !== '…')),
        changed_files: allFiles.length > files.length,
      },
      snapshot: {
        observed_at: new Date().toISOString(),
        ...(view.events.at(-1) === undefined ? {} : { last_event_seq: view.events.at(-1)!.seq }),
      },
      ...(error === undefined ? {} : { error }),
      ...(lastFailure === undefined ? {} : { last_failure: lastFailure }),
      ...(detail === 'summary' ? {} : resultSchema === undefined ? { warnings: ['RESULT_SCHEMA_UNAVAILABLE'] } : { result_schema: resultSchema }),
    };
    return totalMaxChars === undefined ? built : this.enforceTotalBudget(built, totalMaxChars);
  }

  /**
   * "What happens next" — the question a supervisor actually asks, and the one
   * the field set alone cannot answer. A snapshot can be entirely accurate and
   * still ambiguous: `status=queued` with an idle agent, a pending next-step and
   * a completed-turn marker describes three different situations (a driver is
   * about to run / nothing will consume it / the task already ended) depending
   * on whether a goal is armed.
   *
   * This does not collapse status into one label — it names the blocker and what
   * the caller should do, so "wait" and "push it forward" stop looking identical.
   */
  private nextActionOf(input: {
    status: BridgeStatus;
    agentStatus?: 'idle' | 'running';
    pending: { nextTurn: number; nextStep: number };
    waiting: WaitingState;
    goal?: NativeGoalWire;
  }): {
    actionable: boolean;
    waiting_on: 'nothing' | 'agent' | 'goal_round' | 'approval' | 'question' | 'queue' | 'human';
    recommendation: 'wait' | 'approve' | 'answer' | 'send_message' | 'review' | 'done';
    reason: string;
  } {
    const { status, agentStatus, pending, waiting, goal } = input;
    const approvals = waiting.approvals.filter(row => row.source === 'parked').length;
    const questions = waiting.questions.filter(row => row.source === 'parked').length;
    const armed = goal !== undefined && goal.activation === 'armed' && goal.phase === 'active';
    const pendingCount = pending.nextTurn + pending.nextStep;

    if (approvals > 0) {
      return {
        actionable: false,
        waiting_on: 'approval',
        recommendation: 'approve',
        reason: `${approvals} approval(s) parked; nothing runs until one is decided (dsh_approve with approval_id)`,
      };
    }
    if (questions > 0) {
      return {
        actionable: false,
        waiting_on: 'question',
        recommendation: 'answer',
        reason: `${questions} question(s) parked; the agent is waiting on a human (dsh_answer_question)`,
      };
    }
    if (waiting.approvals.length || waiting.questions.length) {
      return {
        actionable: false, waiting_on: waiting.approvals.length ? 'approval' : 'question',
        recommendation: 'review',
        reason: 'Only the DSH log reports an open request. Check the host. The bridge can settle only parked ids.',
      };
    }
    if (agentStatus === 'running') {
      return {
        actionable: true,
        waiting_on: armed ? 'goal_round' : 'agent',
        recommendation: 'wait',
        reason: armed
          ? 'the armed goal is driving this session; rounds continue without a new push'
          : 'the agent is mid-turn; it continues on its own',
      };
    }
    if (armed) {
      return {
        actionable: true,
        waiting_on: 'goal_round',
        recommendation: 'wait',
        reason: pendingCount > 0
          ? `${pendingCount} queued item(s) will be consumed by the armed goal`
          : 'the goal is still active and armed between turns',
      };
    }
    if (pendingCount > 0) {
      // The 19-minute snapshot: queued work, idle agent, no driver.
      return {
        actionable: false,
        waiting_on: 'queue',
        recommendation: 'review',
        reason: `${pendingCount} queued item(s) with no driver observed. Check the queue and goal before sending more.`,
      };
    }
    if (goal && goal.phase !== 'complete') {
      return {
        actionable: false, waiting_on: 'human', recommendation: 'review',
        reason: `Goal is ${goal.phase} (${goal.activation}). Check goal.blocked_reason and revision before continuing.`,
      };
    }
    if (status === 'unknown' || (isTerminalStatus(status) && status !== 'completed')) {
      return {
        actionable: false, waiting_on: 'human', recommendation: 'review',
        reason: `Turn outcome is ${status}. Inspect activity and the turn result before continuing.`,
      };
    }
    if (status === 'completed') {
      return {
        actionable: false,
        waiting_on: 'nothing',
        recommendation: 'done',
        reason: `the last turn ended ${status}; read dsh_get_result or continue with dsh_send_message`,
      };
    }
    return {
      actionable: false,
      waiting_on: 'human',
      recommendation: 'send_message',
      reason: 'idle with no pending work: nothing is scheduled, send a message to continue',
    };
  }

  /** Polling is observational. Dispatch reclaims inactive workspace reservations. */
  async getTaskStatus(
    sessionId: string,
    detail: 'status' | HistoryPage['page']['view'] = 'status',
    maxItems?: number,
    maxChars?: number,
    query: HistoryQuery = {},
  ): Promise<{
    session_id: string;
    status: BridgeStatus;
    live: boolean;
    agent_status?: 'idle' | 'running';
    /** Where current activity comes from (P0-01): 'goal' when an armed native goal drives, 'manual' otherwise; omitted when nothing runs. */
    execution_origin?: 'goal' | 'manual';
    pending: { nextTurn: number; nextStep: number };
    waiting: WaitingState;
    last_turn?: { turn: number; reason?: string };
    updated_at?: string;
    title?: string;
    workspace?: string;
    created_at?: string;
    agent?: { status: 'idle' | 'running'; inbox: { nextTurn: number; nextStep: number } };
    activity?: ReturnType<typeof activityOf>;
    messages?: MessageRow[];
    page?: HistoryPage['page'];
    todos?: { content: string; status: string }[];
    goal?: NativeGoalWire;
    /** Why the session sits where it sits, and what the caller should do (0.9.1). */
    next: {
      /** True when something will progress this session without a new push. */
      actionable: boolean;
      waiting_on: 'nothing' | 'agent' | 'goal_round' | 'approval' | 'question' | 'queue' | 'human';
      recommendation: 'wait' | 'approve' | 'answer' | 'send_message' | 'review' | 'done';
      reason: string;
    };
    /** Read snapshot markers (P1-03): pair this call's fields by revision. */
    snapshot: { observed_at: string; last_event_seq?: number };
  }> {
    if (query.before_seq !== undefined && query.after_seq !== undefined) {
      throw new BridgeError('INVALID_ARGUMENT', 'Use either before_seq or after_seq');
    }
    if (detail === 'status' && (maxItems !== undefined || maxChars !== undefined || Object.values(query).some(v => v !== undefined))) {
      throw new BridgeError('INVALID_ARGUMENT', 'Use a history detail to select, page or limit events');
    }
    if (query.offset !== undefined && query.seq === undefined) throw new BridgeError('INVALID_ARGUMENT', 'offset requires seq');
    if (query.seq !== undefined && (detail !== 'events' || query.turn !== undefined || maxItems !== undefined
      || query.before_seq !== undefined || query.after_seq !== undefined)) {
      throw new BridgeError('INVALID_ARGUMENT', 'Use seq alone with optional offset, max_chars and detail=events');
    }
    const view = await this.loadView(sessionId);
    if (query.turn !== undefined && !view.events.some(e => e.type === 'turn/start' && e.data.turn === query.turn)) {
      throw new BridgeError('TURN_NOT_FOUND', `No turn ${query.turn} in this session`);
    }
    const waiting = this.relays.waitingFor(sessionId, view.events);
    const status = this.statusOf(sessionId, view, waiting);
    const observed = Date.now();
    const pending = pendingOf(view.agent, view.events);
    const span = lastTurnSpan(view.events);
    const extras = this.sessionExtras(sessionId, view.events);
    const title = detail === 'status' ? undefined : titleOf(view, this.ctx.sessionTitle);
    const session =
      detail === 'status'
        ? {}
        : {
            ...(title === undefined ? {} : { title }),
            ...(view.header.cwd === undefined ? {} : { workspace: view.header.cwd }),
            created_at: iso(view.header.createdAt),
            ...(view.agent === undefined
              ? {}
              : { agent: { status: view.agent.status, inbox: { nextTurn: pending.nextTurn, nextStep: pending.nextStep } } }),
            ...historyPage(
              view.events,
              maxItems ?? liveValue(this.cfg.sessionMaxItems),
              maxChars ?? liveValue(this.cfg.sessionMaxChars),
              query, detail,
            ),
          };
    return {
      session_id: sessionId,
      status,
      live: view.agent !== undefined,
      ...(view.agent === undefined ? {} : { agent_status: view.agent.status }),
      ...(view.agent?.status !== 'running'
        ? {}
        : { execution_origin: extras.goal !== undefined && extras.goal.activation === 'armed' ? ('goal' as const) : ('manual' as const) }),
      pending,
      waiting,
      activity: activityOf(view.events, span, observed),
      next: this.nextActionOf({
        status,
        ...(view.agent === undefined ? {} : { agentStatus: view.agent.status }),
        pending,
        waiting,
        ...(extras.goal === undefined ? {} : { goal: extras.goal }),
      }),
      ...(span === undefined ? {} : { last_turn: { turn: span.turn, ...(span.reason === undefined ? {} : { reason: span.reason.kind }) } }),
      updated_at: lastEventTime(view.events),
      ...session,
      snapshot: {
        observed_at: new Date(observed).toISOString(),
        ...(view.events.at(-1) === undefined ? {} : { last_event_seq: view.events.at(-1)!.seq }),
      },
      ...extras,
    };
  }

  // ── Native goals (thin mapping onto ctx.goals) ───────────────────────────

  private goalHost(): GoalHostContext {
    const goals = this.ctx.get('goals') as GoalHostContext['goals'];
    return {
      agents: { get: (sessionId: string) => this.ctx.agents.get(SessionId(sessionId)) },
      goals,
    };
  }

  /** Session-level extras for getSession/getTaskStatus: native goal + agent todos. */
  private sessionExtras(sessionId: string, events: readonly SessionEvent[]): {
    todos?: { content: string; status: string }[];
    goal?: NativeGoalWire;
  } {
    const todos = latestTodos(events);
    const native = nativeGet(this.goalHost(), sessionId);
    return {
      ...(todos === undefined ? {} : { todos }),
      ...(native === undefined ? {} : { goal: nativeGoalWire(sessionId, native) }),
    };
  }

  private async mapStartNative(
    sessionId: string,
    goal: NativeGoalWire,
    extras?: { existing_goal_reused?: boolean; revision_unchanged?: boolean },
  ): Promise<GoalStartResult> {
    const view = await this.loadView(sessionId);
    const status = await this.statusOf(sessionId, view);
    this.releaseWorkspaceIfTerminal(sessionId, status);
    return mapGoalStartNative(sessionId, status, goal, extras);
  }

  async createGoal(input: {
    workspace: string;
    goal: string;
    plan?: string;
    request_id?: string;
    max_goal_rounds?: number;
    workspace_lock_override?: boolean;
  }): Promise<GoalStartResult> {
    return this.startGoal(input);
  }

  async reviseGoal(input: {
    session_id: string;
    goal?: string;
    expected_revision?: number;
    max_goal_rounds?: number;
    request_id?: string;
  }): Promise<GoalStartResult> {
    return this.updateGoal({
      ...input,
      action: 'revise',
    });
  }

  async pauseGoal(sessionId: string): Promise<{
    session_id: string;
    status: BridgeStatus;
    paused: boolean;
    checkpoint_revision: number;
    goal?: NativeGoalWire;
  }> {
    return this.inSessionWorkspace(sessionId, async (workspacePath) => {
      await this.claimWorkspaceIfCold(workspacePath, sessionId, { readOnly: this.isReadOnlySession(sessionId) });
      return this.runReleasingLock(sessionId, 'always', async () => {
        const { native, status } = await this.doPause(sessionId);
        return {
          session_id: sessionId,
          status,
          paused: true,
          checkpoint_revision: native.revision,
          goal: nativeGoalWire(sessionId, native),
        };
      });
    });
  }

  /**
   * Accept the native CAS/transition synchronously BEFORE cancelling anything.
   * Disarming first also prevents a round from starting during cancellation.
   * A successful pause returns only after the host driver is quiescent.
   */
  private async doPause(
    sessionId: string,
    expectedRevision?: number,
  ): Promise<{ native: ReturnType<typeof nativePause>; status: BridgeStatus }> {
    this.adopt(sessionId);
    const agent = await this.ensureAgent(sessionId);
    const current = nativeGet(this.goalHost(), sessionId);
    let native;
    if (current?.phase === 'paused') {
      if (expectedRevision !== undefined && expectedRevision !== current.revision) {
        throw new BridgeError('REVISION_CONFLICT', `expected_revision mismatch: expected ${expectedRevision}, but current revision is ${current.revision}`);
      }
      native = current;
    } else {
      native = nativePause(this.goalHost(), sessionId, expectedRevision);
    }
    this.relays.failClosed(sessionId);
    agent.cancel({ kind: 'user' });
    // whenIdle is guaranteed by the pinned host; optional only for minimal
    // synthetic Agent fixtures used by the unit suite.
    await agent.whenIdle?.();
    this.releaseUnusedWorkspaceLock(sessionId);
    const view = await this.loadView(sessionId);
    return { native, status: this.statusOf(sessionId, view) };
  }

  async resumeGoal(
    sessionId: string,
    requestId?: string,
    expectedRevision?: number,
  ): Promise<GoalStartResult> {
    return this.updateGoal({
      session_id: sessionId,
      action: 'resume',
      request_id: requestId,
      ...(expectedRevision === undefined ? {} : { expected_revision: expectedRevision }),
    });
  }

  async getStructuredResult(sessionId: string): Promise<ResultSchema> {
    return this.structuredResultOf(sessionId, await this.loadView(sessionId));
  }

  private structuredResultOf(sessionId: string, view: LoadedView, selected?: { turn: number; status: BridgeStatus }): ResultSchema {
    const native = selected === undefined ? nativeGet(this.goalHost(), sessionId) : undefined;
    const goal = native === undefined ? undefined : nativeGoalWire(sessionId, native);
    const events = selectResultEvents(view.events, goal);
    return buildResultSchema({
      sessionId,
      ...(goal === undefined ? {} : { goal }),
      events,
      turn: selected?.turn,
      status: selected?.status ?? this.statusOf(sessionId, view),
      workspace: view.header.cwd ?? '',
      evidenceIds: derivedEvidenceIds(sessionId, events),
      credentialRefs: selected ? [] : this.getCredentialStatus()
        .filter((item) => item.credentialAvailable)
        .map((item) => item.credentialRef),
      // Provenance is derived from these scoped facts, never another session's
      // workspace mutation or a previous generation's successful operation.
      warnings: [],
    });
  }

  getCredentialStatus(): CredentialStatus[] {
    const home = this.cfg.dshHome;
    return inspectCredentials({
      env: process.env,
      ...(typeof home === 'string' && home !== '' ? { dshHome: home } : {}),
    });
  }

  private goalReceipt(value: GoalStartResult, shared: boolean, requestId?: string): GoalStartResult {
    const receipt_storage = requestId ? (this.savedGoals.has(requestId) ? 'disk' : 'memory') : undefined;
    return {
      ...value,
      ...(receipt_storage ? { receipt_storage } : {}),
      ...(shared ? { existing_goal_reused: true, revision_unchanged: true } : {}),
    };
  }

  async startGoal(input: StartGoalInput): Promise<GoalStartResult> {
    const plan = input.plan?.trim() ?? '';
    const objective = plan === '' ? input.goal.trim() : `${input.goal.trim()}\n\nPlan:\n${plan}`;
    if (!input.goal.trim()) throw new BridgeError('EMPTY_GOAL', 'goal must not be empty');
    const fingerprint = fingerprintRequest({
      workspace: input.workspace,
      goal: objective,
      session_id: input.session_id ?? '',
      max_goal_rounds: input.max_goal_rounds ?? 0,
      expected_revision: input.expected_revision ?? 0,
      ...(input.workspace_lock_override === true ? { workspace_lock_override: true } : {}),
      ...(input.read_only === true ? { read_only: true } : {}),
    });
    const { value, shared } = await this.goalFlights.run(input.request_id, fingerprint, async () => {
      const workspace = await this.resolveWorkspace(input.workspace);
      return this.workspaceOperations.run(workspace.path, async () => {
        const replayed = await this.replayGoalRequest(input.request_id, fingerprint, 'start_goal', workspace.path);
        if (replayed !== undefined) return replayed;
        return this.startGoalInWorkspace(input, objective, fingerprint, workspace);
      });
    });
    return { ...this.goalReceipt(value, shared, input.request_id), read_only_lock_hint: this.isReadOnlySession(value.session_id) };
  }

  private async startGoalInWorkspace(
    input: StartGoalInput,
    objective: string,
    fingerprint: string,
    resolvedWorkspace: Workspace,
  ): Promise<GoalStartResult> {
    const host = this.goalHost();
    if (host.goals === undefined) throw new BridgeError('GOAL_UNAVAILABLE', 'host goal service (goals) is not injected in this profile');
    if (input.max_goal_rounds !== undefined && (!Number.isSafeInteger(input.max_goal_rounds) || input.max_goal_rounds < 1)) {
      throw new BridgeError('GOAL_INVALID', 'max_goal_rounds must be a positive safe integer');
    }
    let sessionId = input.session_id;
    let createdHere = false;
    let warnings: string[] | undefined;
    const workspacePath = resolvedWorkspace.path;
    const lockOverride = input.workspace_lock_override === true;
    // Bridge-level concurrency classification only: a read-only audit coexists
    // with a mutable lock; native goal semantics do not know this flag. The
    // hint may classify only a session this dispatch creates — it can NEVER
    // downgrade an existing session whose classification is unknown (default:
    // mutable; adversarial review: a bridge reload wiped all local locks).
    const requestedReadOnly = input.read_only === true;

    if (sessionId === undefined || sessionId === '') {
      // Native-equivalent targeting on this workspace: an identical active
      // objective is the same goal (reattach); a completed goal on an existing
      // session may legitimately be replaced by native create (reattach there
      // too). Anything else (paused/blocked foreign objective) falls through.
      let replaceCandidate: string | undefined;
      for (const agent of this.ctx.agents.list()) {
        if (!pathsEqual(agent.session.header?.cwd ?? '', workspacePath)) continue;
        const existingGoal = nativeGet(host, agent.id);
        if (existingGoal === undefined) continue;
        if (existingGoal.phase !== 'complete' && existingGoal.objective === objective) {
          sessionId = agent.id;
          break;
        }
        // A fresh audit hint may classify only a newly created session. Do not
        // implicitly downgrade a completed mutable (or unknown) session.
        if (!requestedReadOnly && existingGoal.phase === 'complete' && replaceCandidate === undefined) {
          replaceCandidate = agent.id;
        }
      }
      if (sessionId === undefined && replaceCandidate !== undefined) {
        sessionId = replaceCandidate;
      }
      if (sessionId === undefined || sessionId === '') {
        if (input.expected_revision !== undefined) throw new BridgeError('REVISION_CONFLICT', 'No matching goal for expected_revision');
        this.assertMutableWorkspaceAvailable(workspacePath, undefined, { override: lockOverride, readOnly: requestedReadOnly });
        const created = await this.createSessionInWorkspace(resolvedWorkspace, titleFromGoal(objective));
        sessionId = created.session_id;
        createdHere = true;
        warnings = created.warnings;
      }
    }
    const view = await this.loadView(sessionId);
    // Validate the actual session binding before loading, adopting or mutating it.
    this.assertSessionWorkspace(sessionId, view.header.cwd, workspacePath);
    return this.runReleasingLock(sessionId, 'on-error', async () => {
      this.adopt(sessionId);
      // Load the session BEFORE any lock acquisition or takeover: validating
      // expected_revision and identical-objective reuse is read-only, and a
      // stale expected_revision must never cancel a foreign writer. (The
      // per-workspace operation queue already serializes competing starts, so
      // the lock's pre-load reservation is unnecessary.)
      await this.ensureAgent(sessionId);
      const current = nativeGet(host, sessionId);
      if (input.expected_revision !== undefined && !current) throw new BridgeError('REVISION_CONFLICT', 'No goal for expected_revision');
      if (input.expected_revision !== undefined && current !== undefined && input.expected_revision !== current.revision) {
        throw new BridgeError('REVISION_CONFLICT',
          `expected_revision mismatch: expected ${input.expected_revision}, but current revision is ${current.revision}`);
      }
      if (current !== undefined && current.phase !== 'complete') {
        if (current.objective === objective
          && (input.max_goal_rounds === undefined || input.max_goal_rounds === current.maxGoalRounds)) {
          if (this.isLockHolderActive(sessionId)) await this.takeWorkspaceLock(workspacePath, sessionId, { override: lockOverride, readOnly: this.isReadOnlySession(sessionId) });
          if (input.request_id !== undefined && input.request_id !== '') {
            this.rememberRequestId(input.request_id, { sessionId, fingerprint, goalId: current.id });
          }
          return await this.mapStartNative(sessionId, nativeGoalWire(sessionId, current), {
            existing_goal_reused: true,
            revision_unchanged: true,
          });
        }
        throw new BridgeError('GOAL_ALREADY_EXISTS',
          `session ${sessionId} already has a ${current.phase} native goal (revision ${current.revision}); use dsh_control_goal`,
          { goal_id: current.id, revision: current.revision });
      }
      // Fresh work never inherits the previous goal's concurrency exemption,
      // even if the host completed/replaced that goal without a terminal read.
      const freshReadOnly = createdHere && requestedReadOnly;
      await this.takeWorkspaceLock(workspacePath, sessionId, { override: lockOverride, readOnly: freshReadOnly });
      const native = nativeCreate(host, sessionId, {
        objective,
        ...(input.max_goal_rounds === undefined ? {} : { max_goal_rounds: input.max_goal_rounds }),
      });
      if (freshReadOnly) this.readOnlySessions.set(sessionId, native.id);
      if (input.request_id !== undefined && input.request_id !== '') {
        this.rememberRequestId(input.request_id, { sessionId, fingerprint, goalId: native.id });
      }
      const result = await this.mapStartNative(sessionId, nativeGoalWire(sessionId, native));
      return warnings ? { ...result, warnings } : result;
    });
  }

  async updateGoal(
    input: {
      session_id: string;
      action?: 'revise' | 'resume' | 'pause';
      goal?: string;
      expected_revision?: number;
      max_goal_rounds?: number;
      request_id?: string;
    },
  ): Promise<GoalStartResult> {
    const sessionId = input.session_id;
    if (sessionId.trim() === '') throw new BridgeError('SESSION_REQUIRED', 'dsh_control_goal requires session_id');
    const action = input.action ?? 'revise';
    const fingerprint = fingerprintRequest({
      session_id: sessionId,
      action,
      goal: input.goal ?? '',
      expected_revision: input.expected_revision ?? 0,
      max_goal_rounds: input.max_goal_rounds ?? 0,
    });
    const { value, shared } = await this.goalFlights.run(input.request_id, fingerprint, () =>
      this.inSessionWorkspace(sessionId, async (workspacePath) => {
        const replayed = await this.replayGoalRequest(input.request_id, fingerprint, 'update_goal', workspacePath);
        if (replayed !== undefined) return replayed;
        const policy: LockPolicy = { readOnly: this.isReadOnlySession(sessionId) };
        await this.claimWorkspaceIfCold(workspacePath, sessionId, policy);
        return this.runReleasingLock(sessionId, 'always', async () => {
          this.adopt(sessionId);
          await this.ensureAgent(sessionId);
          let native;
          if (action === 'resume') {
            await this.takeWorkspaceLock(workspacePath, sessionId, policy);
            native = nativeResume(this.goalHost(), sessionId, input.expected_revision);
          } else if (action === 'pause') {
            ({ native } = await this.doPause(sessionId, input.expected_revision));
          } else {
            if (this.isLockHolderActive(sessionId)) await this.takeWorkspaceLock(workspacePath, sessionId, policy);
            native = nativeEdit(this.goalHost(), sessionId, {
              ...(input.goal === undefined ? {} : { objective: input.goal }),
              ...(input.max_goal_rounds === undefined ? {} : { max_goal_rounds: input.max_goal_rounds }),
              ...(input.expected_revision === undefined ? {} : { expected_revision: input.expected_revision }),
            });
          }
          if (input.request_id !== undefined && input.request_id !== '') {
            this.rememberRequestId(input.request_id, { sessionId, fingerprint, goalId: native.id });
          }
          const mapped = await this.mapStartNative(sessionId, nativeGoalWire(sessionId, native));
          // Parity with dsh_pause_goal: a pause reports the revision it parked
          // at. The value was always inside goal.revision; surfacing it under
          // the same key keeps the two doors interchangeable.
          return action === 'pause' ? { ...mapped, checkpoint_revision: native.revision } : mapped;
        });
      }));
    return this.goalReceipt(value, shared, input.request_id);
  }

  async stopGoal(sessionId: string): Promise<{
    session_id: string;
    stopped: true;
    already_stopped: boolean;
    status: BridgeStatus;
    cleanup_warning?: string;
  }> {
    return this.inSessionWorkspace(sessionId, async (workspacePath) => {
      this.adopt(sessionId);
      let agent = this.ctx.agents.get(SessionId(sessionId));
      if (agent === undefined && this.goalHost().goals !== undefined) {
        await this.claimWorkspaceIfCold(workspacePath, sessionId, { readOnly: this.isReadOnlySession(sessionId) });
        agent = await this.runReleasingLock(sessionId, 'on-error', () => this.ensureAgent(sessionId));
      }
      const view = await this.loadView(sessionId);
      const status = this.statusOf(sessionId, view);
      const current = nativeGet(this.goalHost(), sessionId);
      const waiting = this.relays.waitingFor(sessionId, view.events);
      const alreadyStopped = (current === undefined || current.phase === 'complete')
        && !this.isLockHolderActive(sessionId) && waiting.approvals.length === 0 && waiting.questions.length === 0;
      // Commit disarm/clear before yielding to cancellation. Never release the
      // workspace while the cancelled driver may still write to it.
      if (current !== undefined && current.phase !== 'complete') nativeClear(this.goalHost(), sessionId);
      this.relays.failClosed(sessionId);
      // Cancel + await quiescence for EVERY live agent, even when the goal is
      // already cleared. Public 'idle' status still hides whenIdle-tracked
      // maintenance work (the pinned Agent contract runs maintenance with
      // status idle), and stopping must make that settle before returning.
      // Cancel is a no-op on a truly idle agent.
      if (agent !== undefined) {
        agent.cancel({ kind: 'user' });
        await agent.whenIdle?.();
      }
      this.releaseUnusedWorkspaceLock(sessionId);
      this.readOnlySessions.delete(sessionId);
      // Logs and filename patterns cannot prove ownership. Stopping a session
      // never deletes its files, worktrees or persistent artifacts.
      return {
        session_id: sessionId,
        stopped: true as const,
        already_stopped: alreadyStopped,
        status: alreadyStopped ? status : 'cancelled' as const,
      };
    });
  }

  /**
   * A classification lives only while its goal does: completion, clear, cold
   * reload and external replacement (goal id changed) invalidate it. Pausing
   * retains the same generation's classification.
   */
  private pruneReadOnlyClassification(sessionId: string): void {
    const goalId = this.readOnlySessions.get(sessionId);
    if (goalId === undefined) return;
    const current = nativeGet(this.goalHost(), sessionId);
    if (current?.id !== goalId || current.phase === 'complete') this.readOnlySessions.delete(sessionId);
  }

  private isReadOnlySession(sessionId: string): boolean {
    this.pruneReadOnlyClassification(sessionId);
    return this.readOnlySessions.has(sessionId);
  }

  private isLockHolderActive(sessionId: string): boolean {
    const holderAgent = this.ctx.agents.get(SessionId(sessionId));
    if (holderAgent === undefined) return false;
    if (holderAgent.status === 'running') return true;
    if (holderAgent.inbox.nextTurn.length > 0 || holderAgent.inbox.nextStep.length > 0) return true;
    // Native regime: an armed active goal means the round driver will pick the
    // session back up any moment — the holder remains occupant between rounds.
    const native = nativeGet(this.goalHost(), sessionId);
    return native !== undefined && native.phase === 'active' && native.activation === 'armed';
  }

  private workspaceLockedError(holder: { sessionId: string; goalId: string }): BridgeError {
    return new BridgeError(
      'WORKSPACE_LOCKED',
      `workspace is locked by session ${holder.sessionId} (goal ${holder.goalId}); waiting_for_workspace_lock. Pass workspace_lock_override=true to take over.`,
      {
        status: 'waiting_for_workspace_lock',
        holder_session_id: holder.sessionId,
        holder_goal_id: holder.goalId,
      },
    );
  }

  private assertMutableWorkspaceAvailable(
    workspacePath: string,
    sessionId: string | undefined,
    policy: LockPolicy,
  ): void {
    if (policy.readOnly === true || policy.override === true) return;
    const holder = this.activeWorkspaceHolders(workspacePath, sessionId)[0];
    if (holder !== undefined) throw this.workspaceLockedError(holder);
  }

  /** Includes live host sessions, so a bridge reload cannot forget occupants. */
  private activeWorkspaceHolders(
    workspacePath: string,
    exceptSessionId?: string,
  ): { sessionId: string; goalId: string }[] {
    const holders = new Map<string, { sessionId: string; goalId: string }>();
    const existing = this.workspaceGuard.getLock(workspacePath);
    if (existing !== undefined && existing.sessionId !== exceptSessionId && this.isLockHolderActive(existing.sessionId)) {
      holders.set(existing.sessionId, existing);
    }
    for (const agent of this.ctx.agents.list()) {
      if (agent.id === exceptSessionId || this.isReadOnlySession(agent.id)) continue;
      if (!pathsEqual(agent.session.header.cwd ?? '', workspacePath) || !this.isLockHolderActive(agent.id)) continue;
      holders.set(agent.id, { sessionId: agent.id, goalId: nativeGet(this.goalHost(), agent.id)?.id ?? `session-${agent.id}` });
    }
    return [...holders.values()];
  }

  private async takeWorkspaceLock(
    workspacePath: string,
    sessionId: string,
    policy: LockPolicy,
  ): Promise<void> {
    const override = policy.override === true;
    // Read-only sessions never hold a lock. Classification registration is
    // explicit at the creation site (startGoal) — a missing local lock is NOT
    // evidence a session is read-only (a bridge reload wiped local locks).
    if (policy.readOnly === true) return;
    const holders = this.activeWorkspaceHolders(workspacePath, sessionId);
    if (holders.length > 0 && !override) throw this.workspaceLockedError(holders[0]);
    for (const holder of holders) {
      const agent = this.ctx.agents.get(SessionId(holder.sessionId));
      if (agent === undefined) continue;
      const goal = nativeGet(this.goalHost(), holder.sessionId);
      if (goal?.phase === 'active') nativePause(this.goalHost(), holder.sessionId);
      this.relays.failClosed(holder.sessionId);
      agent.cancel({ kind: 'user' });
      await agent.whenIdle?.();
      this.workspaceGuard.releaseLock(holder.sessionId);
      this.log.warn(`workspace takeover quiesced session ${holder.sessionId}`);
    }
    const lockRes = this.workspaceGuard.acquireMutableLock(workspacePath, sessionId, `goal-${sessionId}`, false, override);
    if (!lockRes.success && lockRes.holder !== undefined) throw this.workspaceLockedError(lockRes.holder);
    this.readOnlySessions.delete(sessionId);
  }

  /** Explicit dispatch cleanup: an armed goal is active even between turns. */
  private releaseUnusedWorkspaceLock(sessionId: string): void {
    if (!this.isLockHolderActive(sessionId)) this.workspaceGuard.releaseLock(sessionId);
  }

  /** Cold sessions must claim the workspace before any load validates them. */
  private async claimWorkspaceIfCold(
    workspacePath: string,
    sessionId: string,
    policy: LockPolicy,
  ): Promise<void> {
    if (this.ctx.agents.get(SessionId(sessionId)) === undefined) {
      await this.takeWorkspaceLock(workspacePath, sessionId, policy);
    }
  }

  /**
   * ONE lock-release skeleton for every dispatch. 'always' releases on success
   * too (the run already advanced the agent, or abandoned its claim);
   * 'on-error' keeps a successful reservation. The release is idempotent, so a
   * failed run under 'always' simply releases twice with no effect.
   */
  private async runReleasingLock<T>(
    sessionId: string,
    mode: 'always' | 'on-error',
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      this.releaseUnusedWorkspaceLock(sessionId);
      throw error;
    } finally {
      if (mode === 'always') this.releaseUnusedWorkspaceLock(sessionId);
    }
  }

  private releaseWorkspaceIfTerminal(sessionId: string, status: BridgeStatus): void {
    if (this.isLockHolderActive(sessionId)) return;
    const lock = this.workspaceGuard.getSessionLock(sessionId);
    // A read cannot revoke a reservation while a dispatch is loading/creating.
    if (lock !== undefined && this.workspaceOperations.isBusy(lock.workspacePath)) return;
    if (isTerminalStatus(status) || status === 'idle' || status === 'unknown') {
      this.workspaceGuard.releaseLock(sessionId);
      this.pruneReadOnlyClassification(sessionId);
    }
  }

  // The observed-mutation ledger was retired with execution-idempotency.ts:
  // evidence ids (derivedEvidenceIds below) are a pure function of facts, and
  // provenance comes from scoped facts — never a stored ledger.

}

/**
 * Evidence ids derive from the session's own events — a pure function of
 * facts, so every read of the same session yields the same list, and the
 * bridge keeps no ledger of its own (execution-idempotency.ts removed).
 */
function derivedEvidenceIds(sessionId: string, events: readonly SessionEvent[]): string[] {
  const ids = new Set<string>();
  for (const tool of foldSessionFacts(events).tools) {
    if (!tool.ok) continue;
    if (idempotencyKindFor(tool.name, tool.command) === undefined) continue;
    ids.add(`exec-${sessionId}:${tool.callId}`);
  }
  return [...ids];
}
