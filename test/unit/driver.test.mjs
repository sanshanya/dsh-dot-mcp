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
function persisted() {
  return fixture({ sessionPersistence: { open: async (id, mode) => {
    assert.equal(mode, 'read');
    return { header, read: async () => ({ events }), close: async () => {} };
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
        assert.deepEqual(Object.keys(page).sort(), ['has_more', 'order']);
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
  assert.equal(catalog.routes[1].unavailable, true);
  for (const invalid of [{ preset: 'bad' }, { model: 'm' }, { provider: 'p', model: 'x' }]) {
    await call('dsh_create_session', { workspace: 'w', initial_message: 'oops', ...invalid }, 'INVALID_ARGUMENT');
  }
  assert.deepEqual(operations, []);
  const view = await call('dsh_create_session', { workspace: 'w', initial_message: 'hello', preset: 'other', provider: 'p', model: 'm' });
  assert.equal(view.preset, 'other');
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
