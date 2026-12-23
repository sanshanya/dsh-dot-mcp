import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { readFileSync } from 'node:fs';
import { Bridge } from '../../lib/bridge.js';

const log = { info() {}, warn() {}, error() {}, debug() {} };

test('fallback model matches the official latest base profile', () => {
  const bridge = new Bridge({ get: () => undefined }, {}, log);
  assert.deepEqual(bridge.agentOptions(), { provider: 'deepseek-official', model: 'deepseek-flash' });
});

test('agent options follow current defaults including reasoning effort', () => {
  let selected = { provider: 'p1', model: 'm1', reasoningEffort: 'high' };
  const defaults = { currentSelection: () => selected };
  const bridge = new Bridge({ get: key => key === 'agentDefaultModel' ? defaults : undefined }, {}, log);
  const options = bridge.agentOptions();
  assert.deepEqual({ ...options }, selected);
  selected = { provider: 'p2', model: 'm2', reasoningEffort: 'low' };
  assert.deepEqual({ ...options }, selected, 'unselected sessions must follow default changes');
});

test('headless overlay only adds workspace, inheriting storage from latest base', () => {
  const overlay = readFileSync(new URL('../../cordis.headless.patch.yml', import.meta.url), 'utf8');
  assert.deepEqual([...overlay.matchAll(/^\s+- id:\s+(\S+)/gm)].map(match => match[1]), ['workspace']);
});

for (const withPreset of [false, true]) {
  test(`setup installs the host model-switch notice without overriding routing (preset=${withPreset})`, async () => {
    const ctx = new Context();
    const mounted = [];
    if (withPreset) ctx.provide('agentPresets', {
      resolve: async () => ({ id: 'test-preset' }),
      mount: async (scope, id) => { mounted.push(id); assert.equal(scope, ctx); },
    });
    const bridge = new Bridge(ctx, {}, log);
    const logged = { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' };
    const agent = { session: { requestHeader: () => ({ config: logged }) } };
    try {
      const composition = await bridge.composeSetupFor(undefined);
      assert.equal(ctx.agent, undefined);
      await composition.setup(ctx, agent);
      // 0.3: every message carries a producer source, and the host's model-switch
      // notice looks for a `snapshot` source (`"form" in message.source`) — a
      // bare {role, content} fixture crashes the host's own pre-step listener.
      const message = { role: 'user', content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } };
      const decision = await ctx.waterfall('agent/pre-step', {
        agent, messages: [message], signal: new AbortController().signal,
        step: 1, modelSelection: { provider: 'new-provider', model: 'new-model' },
      }, async () => ({ kind: 'continue', messages: [message] }));
      assert.equal(decision.messages.length, 2);
      assert.match(decision.messages[1].content[0].text, /model changed/);
      assert.match(decision.messages[1].content[0].text, /new-model/);
      assert.deepEqual(mounted, withPreset ? ['test-preset'] : []);
    } finally { await ctx.fiber.dispose(); }
  });
}

test('listSessions reports queued from public Inbox lists without hasPending', async () => {
  const header = { id: 'queued-session', createdAt: 1 };
  const agent = { id: header.id, status: 'idle', inbox: { nextTurn: [{ id: 'message' }], nextStep: [] },
    session: { header, snapshotEvents: () => [] } };
  const services = { agents: { get: () => agent }, sessions: { list: () => [agent.session] } };
  const bridge = new Bridge({ ...services, get: key => services[key] }, {}, log);
  const rows = await bridge.listSessions({});
  assert.equal(rows[0].status, 'queued');
});
