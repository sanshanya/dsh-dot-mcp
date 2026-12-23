/**
 * The surface contract: which names a deployment serves, what they cost, and
 * whether the served text can point a model at a door that does not exist.
 *
 * These are the V1/V2 release gates that do not need a live host — the budget
 * ratchet (F1), the description caps, core⊂full (F7 static half), the
 * no-dangling-reference rule (F5 static half) and the health self-report.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMcpServer } from '../../lib/mcp.js';
import { Bridge } from '../../lib/bridge.js';
import { measureStatic, loadBudget } from '../../scripts/surface-cost.mjs';
import {
  CORE_TOOL_NAMES,
  FROZEN_TOOL_NAMES,
  FULL_ONLY_TOOL_NAMES,
  TOOL_REPLACEMENTS,
} from '../integration/frozen-wire.mjs';

const names = (surface) => Object.keys(createMcpServer({}, surface)._registeredTools).sort();

function stubBridge({ goalService } = {}) {
  const services = {
    agents: { get: () => undefined, list: () => [] },
    sessions: { list: () => [], get: () => undefined },
    sessionPersistence: { list: async () => [] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    goals: goalService ?? { get: () => undefined, create: () => undefined },
    workspaceRegistry: { list: () => [] },
  };
  const ctx = {
    get: (key) => services[key],
    agents: services.agents,
    sessions: services.sessions,
    sessionPersistence: services.sessionPersistence,
    agentDefaultModel: services.agentDefaultModel,
    on: () => {},
  };
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  return new Bridge(ctx, { sessionMaxItems: 5, sessionMaxChars: 200, resultMaxItems: 10, resultMaxChars: 500 }, log);
}

test('surface: core is the default and serves one door per intent', () => {
  assert.deepEqual(names(), [...CORE_TOOL_NAMES].sort());
  assert.deepEqual(names('core'), [...CORE_TOOL_NAMES].sort());
  assert.equal(names().length, CORE_TOOL_NAMES.length);
});

test('surface: full serves every frozen name', () => {
  assert.deepEqual(names('full'), [...FROZEN_TOOL_NAMES].sort());
  assert.equal(names('full').length, FROZEN_TOOL_NAMES.length);
});

test('surface: core and full differ by exactly the documented doors', () => {
  const core = new Set(names('core'));
  const full = new Set(names('full'));
  for (const name of core) assert.ok(full.has(name), `${name} must also exist on full`);
  assert.deepEqual([...full].filter((n) => !core.has(n)).sort(), [...FULL_ONLY_TOOL_NAMES].sort());
});

test('surface: every full-only goal/session alias has a core door for its verb', () => {
  const core = new Set(names('core'));
  for (const name of FULL_ONLY_TOOL_NAMES) {
    // The credential dump is the one exception: reading secrets has no core door.
    if (name === 'dsh_credential_status') continue;
    const replacement = TOOL_REPLACEMENTS[name];
    assert.ok(replacement, `${name} needs a documented replacement`);
    assert.ok(core.has(replacement), `${name} → ${replacement} must exist on core`);
  }
});

test('F1 budget ratchet: the served vocabulary stays inside its measured budget', async () => {
  const budget = loadBudget();
  for (const surface of ['core', 'full']) {
    const measured = await measureStatic(surface);
    const limits = budget[surface];
    assert.ok(limits, `budget fixture needs a ${surface} entry`);
    assert.ok(
      measured.total <= limits.maxTotal,
      `${surface}: ${measured.total} chars exceeds the ${limits.maxTotal} budget — shrink prose, not capability`,
    );
    assert.equal(measured.tools, limits.tools, `${surface}: tool count drifted from the fixture`);
    for (const row of measured.detail) {
      assert.ok(
        row.total <= limits.maxTool,
        `${row.name}: ${row.total} chars exceeds the ${limits.maxTool} per-tool cap`,
      );
      assert.ok(
        row.description <= limits.maxDescription,
        `${row.name}: description is ${row.description} chars (cap ${limits.maxDescription})`,
      );
    }
  }
});

test('F1 budget ratchet: core is at least 30% cheaper than the 0.8.0 surface', async () => {
  // 0.9.0 reached 45.6% by serving 15 doors. 1.0.0 added the native-tool pair
  // (1,240 chars); 1.1.0 added MCP annotations — machine metadata that clients
  // read for permission hints, not model-facing prose (the `prose` share is
  // unchanged at 4,265). Both are capability/metadata growth, and the
  // description budget tests still hold. 1 - 13,074/19,725 = 33.7%.
  const budget = loadBudget();
  const core = await measureStatic('core');
  const shrink = 1 - core.total / budget.baseline_0_8_0;
  assert.ok(shrink >= 0.3, `core only shrank ${(shrink * 100).toFixed(1)}% against 0.8.0`);
});

test('F5: no core-visible text points at a door that core does not serve', () => {
  const hidden = new Set(FULL_ONLY_TOOL_NAMES);
  const server = createMcpServer({}, 'core');
  for (const [name, tool] of Object.entries(server._registeredTools)) {
    const text = JSON.stringify({
      description: tool.description,
      title: tool.title,
      params: Object.fromEntries(
        Object.entries(tool.inputSchema?.shape ?? {}).map(([key, value]) => [key, value?.description]),
      ),
    });
    for (const hiddenName of hidden) {
      assert.ok(
        !text.includes(hiddenName),
        `${name} mentions ${hiddenName}, which does not exist on core: the model will call a dead door`,
      );
    }
  }
});

test('health reports the surface it was built for, with a name hash', async () => {
  const core = await stubBridge().health('core');
  const full = await stubBridge().health('full');
  assert.equal(core.surface.tier, 'core');
  assert.equal(core.surface.tool_count, CORE_TOOL_NAMES.length);
  assert.equal(full.surface.tier, 'full');
  assert.equal(full.surface.tool_count, FROZEN_TOOL_NAMES.length);
  assert.match(core.surface.tools_sha256, /^[0-9a-f]{16}$/);
  assert.notEqual(core.surface.tools_sha256, full.surface.tools_sha256);
  // The migration map ships as data so a client can translate without guessing.
  assert.equal(core.surface.replacements.dsh_message_status, 'dsh_send_message');
  // 1.2.0 removed the five repeated doors outright: no replacement entry, no
  // hidden alias — full is two diagnostics and nothing else.
  assert.deepEqual(Object.keys(core.surface.replacements), ['dsh_message_status']);
});

test('get_task_status advertises detail without changing the default projection', () => {
  const server = createMcpServer({}, 'core');
  const shape = server._registeredTools.dsh_get_task_status.inputSchema.shape;
  assert.ok('detail' in shape, 'detail is how the read merge stays backward compatible');
  assert.equal(shape.detail.safeParse(undefined).success, true, 'detail must stay optional');
  assert.ok('max_items' in shape && 'max_chars' in shape);
});

test('dsh_control_goal routes actions onto the three goal verbs and rejects missing args', async () => {
  const calls = [];
  const bridge = {
    async startGoal(input) { calls.push(['startGoal', input]); return { ok: 'start' }; },
    async updateGoal(input) { calls.push(['updateGoal', input]); return { ok: 'update' }; },
    async stopGoal(sessionId) { calls.push(['stopGoal', sessionId]); return { ok: 'stop' }; },
  };

  const started = await callTool(bridge, 'dsh_control_goal', { action: 'start', workspace: 'ws-1', goal: 'g', plan: 'p' });
  assert.equal(started.isError, undefined);
  assert.deepEqual(calls.at(-1), ['startGoal', { workspace: 'ws-1', goal: 'g', plan: 'p' }]);

  await callTool(bridge, 'dsh_control_goal', { action: 'revise', session_id: 's1', goal: 'g2', expected_revision: 3 });
  assert.deepEqual(calls.at(-1), ['updateGoal', { session_id: 's1', goal: 'g2', expected_revision: 3, action: 'revise' }]);

  await callTool(bridge, 'dsh_control_goal', { action: 'pause', session_id: 's1' });
  assert.deepEqual(calls.at(-1), ['updateGoal', { session_id: 's1', action: 'pause' }]);

  await callTool(bridge, 'dsh_control_goal', { action: 'resume', session_id: 's1' });
  assert.deepEqual(calls.at(-1), ['updateGoal', { session_id: 's1', action: 'resume' }]);

  await callTool(bridge, 'dsh_control_goal', { action: 'stop', session_id: 's1' });
  assert.deepEqual(calls.at(-1), ['stopGoal', 's1']);

  const missingWorkspace = await callTool(bridge, 'dsh_control_goal', { action: 'start', goal: 'g' });
  assert.equal(missingWorkspace.isError, true);
  assert.equal(missingWorkspace.structuredContent.error.code, 'INVALID_ARGUMENT');

  const missingSession = await callTool(bridge, 'dsh_control_goal', { action: 'pause' });
  assert.equal(missingSession.isError, true);
  assert.equal(missingSession.structuredContent.error.code, 'INVALID_ARGUMENT');
  assert.equal(calls.length, 5, 'a rejected call must not reach the bridge');
});

// ── 0.9.1: error representation and list pagination ─────────────────────────

async function callTool(bridge, name, args = {}) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const server = createMcpServer(bridge, 'core');
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'probe', version: '0' });
  await client.connect(clientSide);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
    await server.close();
  }
}

test('P1: a failure carries ONE object in both representations', async () => {
  const { BridgeError } = await import('../../lib/errors.js');
  const result = await callTool({
    async listSessions() { throw new BridgeError('WORKSPACE_NOT_FOUND', 'no such workspace'); },
  }, 'dsh_list_sessions');

  const body = JSON.parse(result.content[0].text);
  assert.equal(result.isError, true);
  assert.ok(result.structuredContent, 'the structured representation must exist, not be invented downstream');
  assert.deepEqual(result.structuredContent, body, 'body and structuredContent must come from the same object');
  assert.equal(result.structuredContent.error.code, 'WORKSPACE_NOT_FOUND');
  assert.equal(result.structuredContent.error.retryable, false, 'an unknown workspace will not appear on retry');
});

test('P1: retryable distinguishes "try again" from "fix the input"', async () => {
  const { BridgeError } = await import('../../lib/errors.js');
  const locked = await callTool({
    async listSessions() { throw new BridgeError('WORKSPACE_LOCKED', 'held by another session'); },
  }, 'dsh_list_sessions');
  assert.equal(locked.structuredContent.error.retryable, true);

  const internal = await callTool({
    async listSessions() { throw new Error('boom'); },
  }, 'dsh_list_sessions');
  assert.equal(internal.structuredContent.error.code, 'INTERNAL');
  assert.equal(internal.structuredContent.error.retryable, false, 'an internal fault is not fixed by retrying');
});

test('P2: list_sessions says whether another page exists', async () => {
  const rows = [
    { id: 'a', title: 'a', status: 'idle', live: false, updated_at: null },
    { id: 'b', title: 'b', status: 'idle', live: false, updated_at: null },
    { id: 'c', title: 'c', status: 'idle', live: false, updated_at: null },
  ];
  const bridge = { async listSessions(options) { return rows.slice(options.offset ?? 0, (options.offset ?? 0) + options.limit); } };

  const first = JSON.parse((await callTool(bridge, 'dsh_list_sessions', { limit: 2 })).content[0].text);
  assert.equal(first.sessions.length, 2);
  assert.equal(first.page.has_more, true);
  assert.equal(first.page.next_offset, 2);
  assert.equal(first.page.sort, 'created_at desc');

  const second = JSON.parse((await callTool(bridge, 'dsh_list_sessions', { limit: 2, offset: 2 })).content[0].text);
  assert.equal(second.sessions.length, 1);
  assert.equal(second.page.has_more, false);
  assert.equal('next_offset' in second.page, false, 'the last page must not imply another one');
});

test('tool annotations: read-only is claimed only by readers, and only as hints', () => {
  const tools = createMcpServer({}, 'full')._registeredTools;
  const withFlag = (pick) => Object.entries(tools).filter(([, t]) => pick(t.annotations ?? {})).map(([n]) => n).sort();

  // A reader changes nothing: safe to auto-approve, fixed answer, closed world.
  assert.deepEqual(withFlag((a) => a.readOnlyHint === true), [
    'dsh_credential_status', 'dsh_get_result', 'dsh_get_task_status', 'dsh_health',
    'dsh_list_sessions', 'dsh_list_workspaces', 'dsh_message_status', 'dsh_tools',
  ]);
  // Additive writes never delete (destructiveHint=false); they are otherwise
  // left at the spec defaults (open world, not idempotent).
  assert.deepEqual(withFlag((a) => a.destructiveHint === false && a.readOnlyHint !== true), [
    'dsh_answer_question', 'dsh_control_goal', 'dsh_create_session', 'dsh_send_message',
  ]);
  // Idempotent stops.
  assert.deepEqual(withFlag((a) => a.idempotentHint === true && a.readOnlyHint !== true), ['dsh_cancel_task']);
  // approve and native tool calls: all defaults already say "destructive, open
  // world, not idempotent" — they carry no annotations object at all.
  for (const name of ['dsh_approve', 'dsh_tool_call']) assert.equal(tools[name].annotations, undefined);
  // No tool claims to be read-only while also claiming a destructive change.
  for (const [name, tool] of Object.entries(tools)) {
    if (tool.annotations?.readOnlyHint === true) assert.notEqual(tool.annotations.destructiveHint, true, name);
  }
  // Annotations are sent on the real wire, not only kept server-side.
  const listed = Object.values(tools).map((t) => t.annotations).filter(Boolean);
  assert.equal(listed.length, Object.keys(tools).length - 2, 'all but the two decisive doors carry a non-default hint');
});
