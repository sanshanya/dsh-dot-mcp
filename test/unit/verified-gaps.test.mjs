/**
 * Regression tests for gaps verified against commit b78a575e (see the review
 * package). Each test fails on the pre-fix source and passes after the fix; the
 * defect is named in the test title so a future revert is obvious.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge } from '../../lib/bridge.js';
import { fingerprintRequest } from '../../lib/request-id.js';
import { makeGoalsService } from '../helpers/native-goals.mjs';

function makeBridge(agent, extras = {}) {
  const agents = new Map(agent === undefined ? [] : [[agent.id, agent]]);
  const goals = extras.goals ?? makeGoalsService();
  const services = {
    workspaceRegistry: undefined,
    agents: {
      get: (id) => agents.get(String(id)),
      list: () => [...agents.values()],
    },
    goals,
    ...(extras.services ?? {}),
  };
  const bridge = new Bridge(
    {
      agents: services.agents,
      get: (key) => services[key],
      on: () => {},
      effect: () => () => {},
    },
    { dshHome: '', resultMaxChars: 1000, resultMaxItems: 50 },
    { debug() {}, info() {}, warn() {}, error() {} },
  );
  return bridge;
}

function runningAgent(id) {
  return {
    id,
    status: 'running',
    inbox: { nextTurn: [], nextStep: [] },
    // updateGoal follows up on the live agent; the fake only needs the shape.
    followup: async () => {},
    session: { events: [], snapshotEvents() { return this.events; }, header: { cwd: '/tmp/verified-gaps-workspace' } },
  };
}

test('GAP-B2: the request_id fingerprint covers goal fields and intent', () => {
  const base = { workspace: 'ws', goal: 'g', session_id: 's1', action: 'resume' };
  assert.notEqual(
    fingerprintRequest({ ...base, goal: 'goal-one' }),
    fingerprintRequest({ ...base, goal: 'goal-two' }),
  );
  assert.notEqual(
    fingerprintRequest({ ...base, action: 'revise' }),
    fingerprintRequest({ ...base, action: 'resume' }),
  );
  assert.notEqual(
    fingerprintRequest({ ...base, expected_revision: 1 }),
    fingerprintRequest({ ...base, expected_revision: 2 }),
  );
  assert.notEqual(
    fingerprintRequest({ ...base, max_goal_rounds: 12 }),
    fingerprintRequest({ ...base, max_goal_rounds: 64 }),
  );
  assert.notEqual(
    fingerprintRequest({ ...base, workspace_lock_override: true }),
    fingerprintRequest({ ...base }),
  );
  // Identical intent still dedupes — key order is canonicalised.
  assert.equal(
    fingerprintRequest({ ...base, expected_revision: 1 }),
    fingerprintRequest({ expected_revision: 1, ...base }),
  );
});

test('GAP-B2: a reused request_id with different intent is a conflict, not a replay', async () => {
  const goals = makeGoalsService();
  const bridge = makeBridge(runningAgent('s2'), { goals });
  goals.create({ id: 's2' }, { objective: 'fixture goal' });
  goals.__disarm({ id: 's2' });

  const first = await bridge.updateGoal({
    session_id: 's2',
    action: 'resume',
    request_id: 'req-a',
  });
  assert.equal(first.existing_goal_reused, undefined);

  await assert.rejects(
    () => bridge.updateGoal({
      session_id: 's2',
      action: 'revise',
      goal: 'different intent',
      request_id: 'req-a',
    }),
    (error) => error.code === 'REQUEST_ID_CONFLICT',
  );

  // An identical retry is still a benign replay.
  const replay = await bridge.updateGoal({
    session_id: 's2',
    action: 'resume',
    request_id: 'req-a',
  });
  assert.equal(replay.existing_goal_reused, true);
  assert.equal(replay.revision_unchanged, true);
});

test('GAP-B2: request_id replay pre-empts a native resume that would now fail', async () => {
  const goals = makeGoalsService();
  const bridge = makeBridge(runningAgent('s3'), { goals });
  goals.create({ id: 's3' }, { objective: 'fixture goal' });
  goals.__disarm({ id: 's3' });

  await bridge.resumeGoal('s3', 'req-retry');

  // 此后 goal 被宿主标记完成——新鲜的 resume 会被拒绝……
  goals.__setPhase({ id: 's3' }, 'complete');
  // ……但同 request_id 的重放仍应短路取出先前未经重做的结果。
  const replayed = await bridge.resumeGoal('s3', 'req-retry');
  assert.equal(replayed.existing_goal_reused, true);

  // 同一 request_id 搭配意图不同的调用（revise 而非 resume）= 冲突。
  await assert.rejects(
    () => bridge.reviseGoal({ session_id: 's3', goal: 'a different objective', request_id: 'req-retry' }),
    (error) => error.code === 'REQUEST_ID_CONFLICT',
  );
});

// GAP-D6 removed: the heuristic redactor was deleted in 0.7.0 — error payloads
// are no longer scrubbed, by operator decision (trusted-channel model).
// ── run traceability ────────────────────────────────────────────────────────

function countingAgent(id) {
  const agent = runningAgent(id);
  agent.followups = [];
  agent.followup = async (message) => { agent.followups.push(message); };
  return agent;
}

test('GAP-B1: send_message is idempotent only when a request_id is supplied (conflict code IDEMPOTENCY_CONFLICT)', async () => {
  const agent = countingAgent('s5');
  const bridge = makeBridge(agent);

  // No key: unchanged behaviour, two sends queue two turns.
  await bridge.sendMessage('s5', 'do the thing');
  await bridge.sendMessage('s5', 'do the thing');
  assert.equal(agent.followups.length, 2);

  // With a key: the retry is a replay, not a second turn.
  const first = await bridge.sendMessage('s5', 'queued once', 'send-key-1');
  assert.equal(first.accepted, true);
  assert.equal(first.request_id, 'send-key-1');
  assert.equal(first.replayed, undefined);
  const retry = await bridge.sendMessage('s5', 'queued once', 'send-key-1');
  assert.equal(retry.replayed, true);
  assert.equal(agent.followups.length, 3, 'the retry did not queue a fourth turn');

  await assert.rejects(
    () => bridge.sendMessage('s5', 'a different message', 'send-key-1'),
    (error) => error.code === 'IDEMPOTENCY_CONFLICT'
  );
});

test('GAP-B1: goal request ids survive a bridge restart when a dshHome is configured', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bridge-request-ids-'));
  try {
    const first = new Bridge(
      { agents: { get: () => undefined, list: () => [] }, get: () => undefined, on: () => {}, effect: () => () => {} },
      { dshHome: home },
      { debug() {}, info() {}, warn() {}, error() {} },
    );
    first.rememberRequestId('connector-retry-1', { sessionId: 'session-a', fingerprint: 'fp-1' });

    const restarted = new Bridge(
      { agents: { get: () => undefined, list: () => [] }, get: () => undefined, on: () => {}, effect: () => () => {} },
      { dshHome: home },
      { debug() {}, info() {}, warn() {}, error() {} },
    );
    assert.deepEqual(
      restarted.goalRequests.get('connector-retry-1'),
      { sessionId: 'session-a', fingerprint: 'fp-1' },
      'a connector retry after restart must still be recognised as a replay',
    );

    // A malformed file must never block startup.
    writeFileSync(join(home, 'goal-requests.json'), '{ not json');
    const afterCorruption = new Bridge(
      { agents: { get: () => undefined, list: () => [] }, get: () => undefined, on: () => {}, effect: () => () => {} },
      { dshHome: home },
      { debug() {}, info() {}, warn() {}, error() {} },
    );
    assert.equal(afterCorruption.goalRequests.get('connector-retry-1'), undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── relay-only approval design (0.7.0) ─────────────────────────────────────
// The classification matrix, posture and deny list died with approval-policy.ts:
// the bridge parks every managed approval for the remote driver (or defers to
// the host GUI), carrying only raw tool/command plus an advisory drift note.

async function waitPending(bridge) {
  for (let i = 0; i < 100; i += 1) {
    const pending = [...bridge['relays']['approvals'].values()][0];
    if (pending !== undefined) return pending;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return undefined;
}

test('RELAY-1: every managed approval parks verbatim for the driver — no classes, no verdict', async () => {
  const agent = { id: 'relay-1', status: 'idle', session: { events: [], snapshotEvents() { return this.events; } } };
  const bridge = makeBridge(agent);
  bridge.adopt('relay-1');
  const parked = bridge['relays'].decideApproval({
    agent: {
      id: 'relay-1',
      session: {
        events: [
          {
            type: 'tool/call', seq: 1, time: 1,
            data: { turn: 1, callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'git push --force' }) },
          },
        ],
      },
    },
    toolName: 'bash',
    callId: 'c1',
  });
  const pending = await waitPending(bridge);
  assert.ok(pending !== undefined, 'a force-push the old matrix denied outright now parks like everything else');
  assert.equal(pending.capability, undefined);
  assert.equal(pending.level, undefined);
  assert.equal(pending.command, 'git push --force');
  const answer = await bridge.approve('relay-1', pending.id, 'approve');
  assert.equal(answer.outcome, 'allowed-once');
  assert.equal(await parked, 'allowed-once');
});

test('RELAY-2: a workspace write parks verbatim — the bridge attaches no notes of its own', async () => {
  const agent = { id: 'relay-2', status: 'idle', session: { events: [], snapshotEvents() { return this.events; } } };
  const bridge = makeBridge(agent);
  bridge.adopt('relay-2');
  const workspacePath = await mkdtemp(join(tmpdir(), 'relay-drift-'));
  const parked = bridge['relays'].decideApproval({
    agent: { id: 'relay-2', session: { events: [], snapshotEvents() { return this.events; }, header: { cwd: workspacePath } } },
    toolName: 'write',
    callId: 'c2',
  });
  const pending = await waitPending(bridge);
  assert.ok(pending !== undefined, 'a mutating call parks like everything else');
  assert.equal(pending.drift, undefined, 'no drift annotation: the bridge never inspects the tree for the driver');
  const answer = await bridge.approve('relay-2', pending.id, 'approve');
  assert.equal(answer.outcome, 'allowed-once');
  assert.equal(await parked, 'allowed-once');
  rmSync(workspacePath, { recursive: true, force: true });
});
