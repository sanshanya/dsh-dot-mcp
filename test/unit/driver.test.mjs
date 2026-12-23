import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Bridge } from '../../lib/bridge.js';
import { createMcpServer } from '../../lib/mcp.js';
import { resolveConfig } from '../../lib/config.js';
import { historyPage } from '../../lib/session-facts.js';

const log = { info() {}, warn() {}, error() {}, debug() {} };
const registry = { list: () => [{ id: 'w', title: 'demo', path: '/work', sessionIds: [], attachSession() {} }] };
function fixture(services = {}, config = {}) {
  const ctx = { agents: { get() {}, list: () => [] }, sessions: { list: () => [] },
    workspaceRegistry: registry, ...services, get(key) { return this[key]; } };
  return new Bridge(ctx, { sessionMaxChars: 200, sessionMaxItems: 20, resultMaxChars: 800, resultMaxItems: 50, ...config }, log);
}
async function connect(t, bridge) {
  const server = createMcpServer(bridge);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'driver', version: '1' });
  await server.connect(b);
  await client.connect(a);
  t.after(async () => { await client.close(); await server.close(); });
  return async (name, args = {}, error) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError === true, Boolean(error), result.content[0].text);
    const body = JSON.parse(result.content[0].text);
    if (error) assert.equal(body.error.code, error);
    return body;
  };
}
const event = (seq, type, data) => ({ seq, type, data, time: 1000 + seq });
const text = value => ({ type: 'text', text: value });
const human = (seq, value, kind = 'user') => event(seq, 'user/message', { source: { kind }, content: [text(value)] });
const reply = (seq, turn, value) => event(seq, 'assistant/message', {
  turn, message: { content: [{ type: 'reasoning', text: 'private' }, text(value)] },
});
const result = (seq, turn, output) => event(seq, 'tool/result', {
  turn, step: 1, message: { source: { kind: 'tool', callId: 'c' }, content: [text(output)] },
});
const events = [
  event(0, 'turn/start', { turn: 1 }), human(1, 'first'), human(2, 'noise', 'time-context'),
  event(3, 'tool/call', { turn: 1, step: 1, name: 'edit', arguments: '{"path":"file1"}', callId: 'c' }),
  result(4, 1, 'failure\n[exit code: 1]'), reply(5, 1, 'earlier'),
  event(6, 'turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'first failed', code: 'E1' } } }),
  event(7, 'turn/start', { turn: 2 }), human(8, 'second'), human(9, 'noise', 'compact-checkpoint'),
  result(10, 1, 'compacted replay'), reply(11, 2, '  '),
  event(12, 'tool/call', { turn: 2, step: 1, name: 'write', arguments: '{"path":"file2"}', callId: 'c' }),
  result(13, 2, 'ok'), reply(14, 2, 'later'), event(15, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
];
const header = { id: 's', cwd: '/work', createdAt: 1 };
function persisted(log = events) {
  return fixture({ sessionPersistence: { open: async (id, mode) => {
    assert.equal(mode, 'read');
    return { header, read: async () => ({ events: log }), close: async () => {} };
  } } });
}

test('cold handoff over MCP shows real user turns and never adopts the session', async t => {
  const bridge = persisted();
  const call = await connect(t, bridge);
  const read = args => call('dsh_get_task_status', { session_id: 's', ...args });
  const status = await read({});
  assert.equal('messages' in status, false);
  assert.equal(status.snapshot.last_event_seq, 15);
  const users = await read({ detail: 'requests' });
  assert.deepEqual(users.messages.map(m => [m.turn, m.text]), [[2, 'second'], [1, 'first']]);
  const dialogue = await read({ detail: 'session' });
  assert.deepEqual(dialogue.messages.map(m => m.text), ['later', 'second', 'earlier', 'first']);
  const trace = await read({ detail: 'trace', turn: 1 });
  assert.deepEqual(trace.messages.map(m => m.seq), [5, 4, 3, 1]);
  assert.equal(trace.messages[1].ok, false);
  assert.equal(trace.messages[1].exitCode, 1);
  assert.equal(trace.messages[2].call_id, trace.messages[1].call_id);
  assert.equal(trace.messages[2].name, 'edit');
  assert.equal(trace.status, 'completed');
  assert.equal(bridge.managed.size, 0);
});

test('exclusive cursors page both ways across compaction, reused ids and gaps', () => {
  const expected = [1, 3, 4, 5, 8, 12, 13, 14];
  for (const forward of [true, false]) {
    let query = forward ? { after_seq: 0 } : {};
    const seen = [];
    for (let i = 0; i <= expected.length; i++) {
      const { messages, page } = historyPage(events, 2, 100, query, 'trace');
      seen.push(...messages.map(m => m.seq));
      if (!page.has_more) {
        assert.equal(page.next_before_seq ?? page.next_after_seq, undefined);
        break;
      }
      query = forward ? { after_seq: page.next_after_seq } : { before_seq: page.next_before_seq };
    }
    assert.deepEqual(seen, forward ? expected : expected.toReversed());
  }
});

test('an open turn and growing log retain turn numbers and payload limits', () => {
  const growing = events.slice(0, 9).concat(human(20, 'a'.repeat(24000)), human(21, 'b'.repeat(24000)));
  const first = historyPage(growing, 100, 20000);
  assert.equal(first.messages[0].truncated, true);
  assert.equal(first.messages[0].turn, 2);
  assert.equal(first.page.next_before_seq, 21);
  growing.push(reply(22, 2, 'fresh'));
  const older = historyPage(growing, 1, 100, { before_seq: first.page.next_before_seq });
  assert.deepEqual(older.messages.map(m => m.seq), [20]);
  assert.deepEqual(historyPage(growing, 5, 100, { after_seq: 21 }).messages.map(m => m.seq), [22]);
});

test('turn-specific result isolates failures, files, status and structured evidence', async t => {
  const bridge = persisted();
  const call = await connect(t, bridge);
  const earlier = await call('dsh_get_result', { session_id: 's', turn: 1 });
  assert.equal(earlier.status, 'failed');
  assert.equal(earlier.error.code, 'E1');
  assert.equal(earlier.assistant_text, 'earlier');
  assert.equal(earlier.tool_calls[0].isError, true);
  assert.deepEqual(earlier.changed_files, ['file1']);
  assert.deepEqual(earlier.result_schema.changes.changed_files, ['file1']);
  assert.equal(earlier.result_schema.provenance.turn, 1);
  assert.equal(earlier.result_schema.provenance.goal_id, undefined);
  assert.equal(earlier.snapshot.last_event_seq, 6);
  const latest = await call('dsh_get_result', { session_id: 's' });
  assert.equal(latest.status, 'completed');
  assert.equal(latest.last_failure.turn, 1);
  assert.deepEqual(latest.changed_files, ['file2']);
  assert.equal(latest.tool_calls[0].isError, false);
  await call('dsh_get_result', { session_id: 's', turn: 3 }, 'TURN_NOT_FOUND');
  await call('dsh_get_task_status', { session_id: 's', detail: 'trace', turn: 3 }, 'TURN_NOT_FOUND');
  await call('dsh_get_task_status', { session_id: 's', before_seq: 3 }, 'INVALID_ARGUMENT');
  await call('dsh_get_task_status', { session_id: 's', detail: 'session', before_seq: 4, after_seq: 1 }, 'INVALID_ARGUMENT');
  assert.equal(bridge.managed.size, 0);
});

test('catalog is opt-in, invalid selections fail before create and routing precedes first message', async t => {
  let lookups = 0;
  const operations = [];
  const agents = new Map();
  const bridge = fixture({
    agentPresets: { defaultId: 'standard', list: async () => [{ id: 'standard' }, { id: 'other' }, { id: 'bad', broken: 'err' }],
      resolve: async id => id === 'other' ? { id } : { id, broken: 'err' } },
    llm: { listProviders: () => [{ id: 'p' }, { id: 'unavailable' }],
      async listModels(p) { lookups++; if (p !== 'p') throw new Error('offline'); return [{ id: 'm' }]; },
      isModelInCatalog: async (p, m) => p === 'p' && m === 'm' },
    agents: { get: id => agents.get(id), list: () => [...agents.values()],
      async create({ sessionId: id, meta }) {
        operations.push(meta.agentPreset);
        const agent = { id, status: 'idle', inbox: { nextStep: [], nextTurn: [] },
          session: { header: { ...header, id }, snapshotEvents: () => [] },
          model: { select: route => operations.push(route) }, followup: msg => operations.push(msg.content[0].text) };
        agents.set(id, agent);
        return { agent };
      } },
  });
  const call = await connect(t, bridge);
  await call('dsh_health');
  assert.equal(lookups, 0);
  const { create_options: catalog } = await call('dsh_health', { options: true });
  assert.deepEqual(catalog.presets, ['standard', 'other']);
  assert.deepEqual(catalog.unavailable_presets, ['bad']);
  assert.equal(catalog.routes[1].unavailable, true);
  for (const invalid of [{ preset: 'bad' }, { model: 'm' }, { provider: 'p', model: 'x' }]) {
    await call('dsh_create_session', { workspace: 'w', initial_message: 'oops', ...invalid }, 'INVALID_ARGUMENT');
  }
  assert.deepEqual(operations, []);
  const view = await call('dsh_create_session', { workspace: 'w', initial_message: 'hello', preset: 'other', provider: 'p', model: 'm' });
  assert.equal(view.preset, 'other');
  assert.equal(view.warnings, undefined);
  assert.deepEqual(operations, ['other', { provider: 'p', model: 'm' }, 'hello']);
});

test('workspace registration is opt-in on both surfaces and constrained to the real root', async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'workspace-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'work');
  const repo = join(root, 'repo');
  await mkdir(repo, { recursive: true });
  await mkdir(join(dir, 'work-other'));
  await writeFile(join(root, 'file'), 'x');
  await symlink(join(dir, 'work-other'), join(root, 'escape'), 'junction');
  const calls = [];
  const registry = { list: () => [], create: async path => { calls.push(path); return { path, title: 'repo', id: 'new' }; } };
  const services = { workspaceRegistry: registry };
  const off = fixture(services);
  const on = fixture(services, { workspaceRoots: resolveConfig({ workspaceRoots: [root] }, {}).workspaceRoots });
  for (const tier of ['core', 'full']) {
    for (const bridge of [on, off]) {
      const names = Object.keys(createMcpServer(bridge, tier)._registeredTools);
      assert.equal(names.includes('dsh_add_workspace'), bridge === on);
      assert.deepEqual((await bridge.health(tier)).surface.tools, names);
    }
  }
  await assert.rejects(on.createSession(repo), { code: 'WORKSPACE_NOT_FOUND' });
  const call = await connect(t, on);
  for (const path of [dir, join(root, 'escape'), join(dir, 'work-other')]) {
    await call('dsh_add_workspace', { path }, 'WORKSPACE_NOT_ALLOWED');
  }
  for (const path of ['relative', join(root, 'file'), join(root, 'missing')]) {
    await call('dsh_add_workspace', { path }, 'INVALID_ARGUMENT');
  }
  assert.deepEqual(calls, []);
  assert.equal((await call('dsh_add_workspace', { path: repo })).id, 'new');
  assert.deepEqual(calls, [repo]);
});

test('a duplicate workspace title fails closed and still accepts an exact id', async () => {
  const bridge = fixture({ workspaceRegistry: { list: () => [
    { id: 'a', path: '/a', title: 'demo' }, { id: 'b', path: '/b', title: 'demo' },
  ] } });
  await assert.rejects(bridge.resolveWorkspace('demo'), { code: 'WORKSPACE_AMBIGUOUS' });
  assert.equal((await bridge.resolveWorkspace('b')).path, '/b');
});

test('native tool discovery can read just names or one exact schema', async t => {
  const rows = [{ name: 'read', parameters: {} }, { name: 'read_file', parameters: {} }];
  const call = await connect(t, { listNativeTools: async session_id => ({ session_id, tools: rows, count: rows.length }) });
  const brief = await call('dsh_tools', { session_id: 's', brief: true });
  assert.deepEqual(brief.tools, ['read', 'read_file']);
  const one = await call('dsh_tools', { session_id: 's', name: 'read' });
  assert.equal(one.count, 1);
  assert.deepEqual(one.tools, [rows[0]]);
});

test('every sequence is indexed and each filtered event counted once across both cursor directions', () => {
  for (const detail of ['events', 'requests', 'session', 'trace']) {
    for (const forward of [true, false]) {
      let query = forward ? { after_seq: -1 } : {};
      const seen = [], filtered = {};
      let scanned = 0;
      for (let i = 0; i < 30; i++) {
        const { messages, page } = historyPage(events, 1, 100, query, detail);
        assert.equal(page.view, detail);
        scanned += page.scanned;
        for (const [key, count] of Object.entries(page.filtered)) filtered[key] = (filtered[key] ?? 0) + count;
        seen.push(...messages);
        if (!page.has_more) break;
        assert.equal(page.limited_by, 'max_items');
        query = forward ? { after_seq: page.next_after_seq } : { before_seq: page.next_before_seq };
      }
      assert.equal(scanned, events.length);
      assert.equal(scanned, seen.length + Object.values(filtered).reduce((a, b) => a + b, 0));
      assert.doesNotMatch(JSON.stringify(seen), /private|noise/);
      if (detail === 'events') {
        assert.deepEqual(filtered, {});
        assert.deepEqual(seen.map(m => m.seq), (forward ? events : events.toReversed()).map(e => e.seq));
        assert.equal(seen.find(m => m.seq === 10).replay_of, 4);
        assert.equal(seen.find(m => m.seq === 9).metadata_only, true);
        assert.equal(seen.find(m => m.seq === 5).non_text_blocks, 1);
      } else {
        assert.equal(filtered.injected, 2);
        if (detail === 'trace') assert.equal(filtered.replayed_result, 1);
      }
    }
  }
  const scoped = historyPage(events, 20, 100, { turn: 2 }, 'events');
  assert.equal(scoped.page.filtered.other_turn, 8);
});

test('MCP reassembles over 100k UTF-16 units without markers or split pairs', async t => {
  const original = '字'.repeat(99) + '🌍' + '中文🌙'.repeat(35000) + '\r\n   ';
  const call = await connect(t, persisted([events[0], human(1, original)]));
  const read = args => call('dsh_get_task_status', { session_id: 's', ...args });
  let row = (await read({ detail: 'requests', max_chars: 100 })).messages[0];
  assert.equal(row.next_offset, 99);
  const parts = [row.text];
  while (row.next_offset !== undefined) {
    const offset = row.next_offset;
    row = (await read({ seq: row.seq, offset, max_chars: 100000 })).messages[0];
    assert.equal(row.text_chars, original.length);
    assert.equal(row.offset, offset);
    assert.equal(row.text.isWellFormed(), true);
    parts.push(row.text);
  }
  assert.equal(parts.join(''), original);
  for (const args of [{ seq: 1, offset: 100 }, { seq: 1, offset: 200001 }, { seq: 1, turn: 1 },
    { detail: 'events', offset: 1 }, { max_chars: 500 }, { seq: 1, before_seq: 3 }]) {
    await call('dsh_get_task_status', { session_id: 's', ...args }, 'INVALID_ARGUMENT');
  }
  await call('dsh_get_task_status', { session_id: 's', seq: 2 }, 'EVENT_NOT_FOUND');
});

test('open turn, idle queues and tool waits never inherit a previous completion', async t => {
  const extended = [...events, event(16, 'turn/start', { turn: 3 }),
    event(17, 'tool/call', { turn: 3, step: 2, name: 'fetch', callId: 'c', arguments: '{}' })];
  const call = await connect(t, persisted(extended));
  const poll = () => call('dsh_get_task_status', { session_id: 's' });
  const open = await poll();
  assert.equal(open.status, 'unknown');
  assert.equal(open.next.recommendation, 'review');
  assert.equal(open.activity.open_turn, 3);
  assert.equal(open.activity.step, 2);
  assert.equal(open.activity.last_event, 'tool/call');
  assert.equal(open.activity.pending_tools, 1);
  assert.deepEqual(open.activity.oldest_pending_tool, { seq: 17, name: 'fetch' });
  assert.equal(open.activity.since_event_ms, Date.parse(open.snapshot.observed_at) - 1017);
  assert.equal((await call('dsh_get_result', { session_id: 's' })).status, 'unknown');
  extended.push(event(18, 'tool/result', { ...result(18, 3, 'ok').data, step: 2 }));
  assert.equal((await poll()).activity.pending_tools, undefined);
  for (const reason of ['blocked', 'interrupted', 'aborted', 'max-tokens', 'error', 'completed']) {
    extended.push(event(19, 'turn/end', { turn: 3, reason: { kind: reason } }));
    const ended = await poll();
    assert.equal(ended.next.recommendation, reason === 'completed' ? 'done' : 'review');
    extended.pop();
  }
});

test('list_sessions probes beyond 100 and discloses unknown cold metadata', async t => {
  const headers = Array.from({ length: 101 }, (_, i) => ({ ...header, id: 's' + i, createdAt: 1 + i }));
  const call = await connect(t, fixture({ sessionPersistence: { list: async () => headers.map(header => ({ header })) } }));
  const first = await call('dsh_list_sessions', { limit: 100 });
  assert.equal(first.sessions.length, 100);
  assert.equal(first.page.next_offset, 100);
  assert.equal(first.page.has_more, true);
  const last = await call('dsh_list_sessions', { limit: 100, offset: first.page.next_offset });
  assert.equal(last.page.has_more, false);
  assert.deepEqual(last.sessions.map(s => s.session_id), ['s0']);
  const missing = await call('dsh_list_sessions', { query: 'search', updated_after: '2000-01-01T00:00:00Z' });
  assert.deepEqual(missing.page.unavailable, { title: 101, updated_at: 101 });
});

test('reject ignored goal arguments and do not interpret a read failure as an absent session', async t => {
  const bridge = fixture({ sessionPersistence: { open: async () => { throw new Error('corrupt'); } } });
  const call = await connect(t, bridge);
  for (const args of [{ action: 'stop', expected_revision: 1 }, { action: 'pause', goal: 'ignored' },
    { action: 'resume', workspace_lock_override: true }, { action: 'revise' }]) {
    await call('dsh_control_goal', { session_id: 's', ...args }, 'INVALID_ARGUMENT');
  }
  await call('dsh_create_session', { workspace: 'w', initial_message: '  ' }, 'INVALID_ARGUMENT');
  await call('dsh_get_task_status', { session_id: 's' }, 'SESSION_READ_FAILED');
  assert.equal(bridge.managed.size, 0);
  for (const tool of Object.values(createMcpServer(bridge, 'full')._registeredTools)) {
    assert.equal(tool.inputSchema.safeParse({ unexpected: 'ignored?' }).success, false);
  }
});

test('missing, mismatched or ambiguous native responses never claim success', async () => {
  for (const results of [[], [{ callId: 'wrong', result: { isError: false } }], [{}, {}]]) {
    const bridge = fixture({ agents: { get: () => ({ id: 's' }) }, tools: { execute: async () => ({ results }) } });
    await assert.rejects(bridge.callNativeTool('s', 'test', {}), { code: 'TOOL_RESULT_MISSING' });
  }
});

test('all total budget boundaries include final flags, omission counts and size digits', async () => {
  const bridge = persisted();
  const view = await bridge.getResult('s', 100, 'full');
  view.tool_calls[0].arguments = 'x'.repeat(2000);
  view.error = { code: 'TEST', message: 'm'.repeat(200) };
  let stubbed = false, exceeded = false;
  for (let budget = 500; budget < 3100; budget++) {
    const next = bridge.enforceTotalBudget(structuredClone(view), budget);
    const size = JSON.stringify(next, null, 2).length;
    if (next.truncated.over_budget) {
      exceeded = true;
      assert.ok(size > budget);
      assert.equal(next.truncated.served_chars, size);
    } else assert.ok(size <= budget);
    if (!next.result_schema) assert.equal(next.truncated.result_schema, true);
    if (!next.last_failure) assert.equal(next.truncated.last_failure, true);
    if (next.tool_calls[0]?.arguments === '…') {
      stubbed = true;
      assert.equal(next.truncated.tool_calls, true);
      assert.equal(next.omitted_counts.tool_calls, 0);
    }
  }
  assert.ok(stubbed && exceeded);
});

test('legacy receipt fingerprints remain replayable and new writes never copy message text', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'receipts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const old = { request_id: 'rid', session_id: 's', mode: 'queue', accepted_at: '2025-01-01',
    payload_hash: JSON.stringify({ session_id: 's', message: 'private-message', mode: 'queue' }) };
  await writeFile(join(dir, 'message-receipts.json'), JSON.stringify({ receipts: [old] }));
  await writeFile(join(dir, 'goal-requests.json'), JSON.stringify({ records: [['gid', { sessionId: 's', fingerprint: '{"goal":"secret"}' }]] }));
  const bridge = fixture({}, { dshHome: dir });
  const replay = await bridge.sendMessage('s', 'private-message', 'rid');
  assert.equal(replay.replayed, true);
  assert.equal(replay.receipt_storage, 'disk');
  assert.match(bridge.messageStatus('s', 'rid').payload_hash, /^[0-9a-f]{64}$/);
  const { fingerprintRequest } = await import('../../lib/request-id.js');
  assert.equal(bridge.goalRequests.get('gid').fingerprint, fingerprintRequest({ goal: 'secret' }));
  assert.doesNotMatch(fingerprintRequest({ goal: 'secret' }), /secret/);
});

test('log-only approvals are visible without offering an unusable bridge action', async t => {
  const call = await connect(t, persisted([...events, event(16, 'approval/asked', { id: 'host', toolName: 'read' })]));
  const status = await call('dsh_get_task_status', { session_id: 's' });
  assert.equal(status.waiting.approvals[0].source, 'log');
  assert.equal(status.next.waiting_on, 'approval');
  assert.equal(status.next.recommendation, 'review');
  const { mapGoalStartNative } = await import('../../lib/goal-native.js');
  for (const state of ['waiting_for_user', 'waiting_for_approval']) {
    const result = mapGoalStartNative('s', state, { phase: 'active', activation: 'armed' });
    assert.equal(result.continuation_required, false);
  }
});

test('partially created sessions report their id, stage, warnings and initial delivery', async t => {
  let sent = 0;
  const agents = new Map();
  const bridge = fixture({
    sessionPersistence: { list: async () => { throw new Error('unavailable'); } },
    workspaceRegistry: { list: () => [{ ...registry.list()[0], async attachSession() { throw new Error('unavailable'); } }] },
    llm: { isModelInCatalog: async () => true },
    agents: {
      get: id => agents.get(id), list: () => [...agents.values()],
      async create({ sessionId: id }) {
        const agent = { id, status: 'idle', inbox: { nextStep: [], nextTurn: [] },
          session: { header: { ...header, id }, snapshotEvents: () => [] },
          model: { select() { throw new Error('unavailable'); } }, followup() { sent++; } };
        agents.set(id, agent);
        return { agent };
      },
    },
  });
  const call = await connect(t, bridge);
  const health = await call('dsh_health');
  assert.equal(health.sessions.persisted, null);
  assert.deepEqual(health.warnings, ['SESSION_LIST_FAILED']);
  const { error } = await call('dsh_create_session', {
    workspace: 'w', title: 'title', initial_message: 'hello', provider: 'p', model: 'm',
  }, 'SESSION_PARTIAL');
  assert.equal(error.retryable, false);
  assert.equal(error.details.stage, 'model_selection');
  assert.equal(error.details.initial_message, 'not_sent');
  assert.deepEqual(error.details.warnings, ['WORKSPACE_ATTACH_FAILED', 'TITLE_SERVICE_UNAVAILABLE']);
  assert.ok(agents.has(error.details.session_id));
  assert.equal(sent, 0);
  const created = await call('dsh_create_session', { workspace: 'w', title: 'title' });
  assert.deepEqual(created.warnings, error.details.warnings);
  const receipt = await call('dsh_send_message', { session_id: created.session_id, message: 'once', request_id: 'key' });
  assert.equal(receipt.receipt_storage, 'memory');
  assert.equal(sent, 1);
});

test('a call id reused in another step keeps both results and original arguments', async () => {
  const log = [...events.slice(0, 5),
    event(5, 'tool/call', { ...events[3].data, step: 2, name: 'read', arguments: '{}' }),
    event(6, 'tool/result', { ...result(6, 1, 'ok').data, step: 2 }),
    event(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
  const resultView = await persisted(log).getResult('s');
  assert.deepEqual(resultView.tool_calls.map(c => [c.name, c.isError]), [['edit', true], ['read', false]]);
  assert.equal(historyPage(log, 100, 100, {}, 'trace').messages.filter(m => m.role === 'tool_result').length, 2);
});

test('unknown MCP keys fail before write dispatch, including a misspelled retry key', async t => {
  let writes = 0;
  const server = createMcpServer({ sendMessage: async () => { writes++; } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'strict', version: '1' });
  await server.connect(b);
  await client.connect(a);
  t.after(async () => { await client.close(); await server.close(); });
  const result = await client.callTool({ name: 'dsh_send_message', arguments: { session_id: 's', message: 'hello', requset_id: 'x' } });
  assert.equal(result.isError, true);
  assert.equal(writes, 0);
});
