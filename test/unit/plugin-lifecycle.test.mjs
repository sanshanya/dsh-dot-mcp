import { test } from 'node:test';
import { CORE_TOOL_NAMES, FROZEN_TOOL_NAMES, FULL_ONLY_TOOL_NAMES } from '../integration/frozen-wire.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, name, Config } from '../../lib/index.js';
import { createMcpServer } from '../../lib/mcp.js';
import { startHttpServer } from '../../lib/http.js';


function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
    server.on('error', reject);
  });
}

async function waitListening(port, timeoutMs = 8000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      await response.text();
      return response.status;
    } catch (error) {
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
  throw last ?? new Error(`port ${port} never accepted connections`);
}

async function waitClosed(port, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      await response.text();
      await new Promise((resolve) => setTimeout(resolve, 40));
    } catch {
      return;
    }
  }
  throw new Error(`port ${port} still accepted connections after close`);
}

function pluginCtx() {
  const disposers = [];
  const services = {
    agents: { get: () => undefined, list: () => [] },
    sessions: { list: () => [], get: () => undefined },
    sessionPersistence: { list: async () => [] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
  };
  return {
    disposers,
    ctx: {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      get: (key) => services[key],
      agents: services.agents,
      sessions: services.sessions,
      sessionPersistence: services.sessionPersistence,
      agentDefaultModel: services.agentDefaultModel,
      on: () => () => true,
      inject: () => ({}),
      effect: (execute) => {
        const disposer = execute();
        disposers.push(disposer);
        return disposer;
      },
    },
  };
}

test('shipped plugin entry exports name, apply, and Config', async () => {
  assert.equal(name, 'dot-mcp');
  assert.equal(typeof apply, 'function');
  assert.ok(Config);
});

test('the default surface is core: one door per intent', () => {
  const server = createMcpServer({});
  const names = Object.keys(server._registeredTools).sort();
  assert.deepEqual(names, [...CORE_TOOL_NAMES].sort());
  assert.equal(names.length, 15);
});

test('the full surface serves every frozen name', () => {
  const server = createMcpServer({}, 'full');
  const names = Object.keys(server._registeredTools).sort();
  assert.deepEqual(names, [...FROZEN_TOOL_NAMES].sort());
  assert.equal(names.length, 22);
});

test('core and full are the same table split by surface, not two tables', () => {
  // The whole point of the split: nothing may exist on core that full lacks,
  // and the difference must be exactly the documented full-only doors.
  const core = new Set(CORE_TOOL_NAMES);
  const all = new Set(FROZEN_TOOL_NAMES);
  for (const name of core) assert.ok(all.has(name), `${name} is on core but not frozen`);
  assert.deepEqual(
    [...all].filter((n) => !core.has(n)).sort(),
    [...FULL_ONLY_TOOL_NAMES].sort(),
  );
});

test('request_id is optional in the advertised schema wherever offered (0.7.x bug)', () => {
  const server = createMcpServer({}, 'full');
  for (const name of FROZEN_TOOL_NAMES) {
    const shape = server._registeredTools[name].inputSchema?.shape ?? {};
    // Exception: dsh_message_status LOOKS UP a receipt — request_id is its key,
    // not an idempotency option, and stays required.
    if ('request_id' in shape && name !== 'dsh_message_status') {
      assert.ok(shape.request_id.safeParse(undefined).success,
        `${name}: request_id must be optional in the advertised schema (handler treats it optional)`);
    }
  }
});

test('package clean script is ESM-safe under type:module', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.type, 'module');
  assert.match(manifest.scripts.clean, /import\s*\{[^}]*rmSync/);
  assert.doesNotMatch(manifest.scripts.clean, /\brequire\s*\(/);
});

test('shared DSH host contracts are peers instead of ordinary dependencies', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const sharedHostPackages = ['@deepseek-ai/cordis', '@deepseek-ai/dsh-llm'];

  for (const packageName of sharedHostPackages) {
    assert.equal(manifest.dependencies?.[packageName], undefined);
    assert.equal(typeof manifest.peerDependencies?.[packageName], 'string');
    assert.equal(typeof manifest.devDependencies?.[packageName], 'string');
  }
});

test('package manifest pins ONE host baseline across every section', () => {
  // The invariant is not "equals 0.2.1-rc.X" — writing a literal here means every
  // host bump has to edit a test, and the realistic failure is a HALF bump (peer
  // moved, dev left behind) which resolves to a tree that cannot install:
  //   ERESOLVE: peer @deepseek-ai/dsh-llm@rc.5 from dsh-agent@rc.5
  //             found @deepseek-ai/dsh-agent@rc.2
  // So assert consistency, not a number: one baseline, every section, no ranges.
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const pins = new Map();
  for (const section of ['peerDependencies', 'devDependencies']) {
    for (const [packageName, version] of Object.entries(manifest[section] ?? {})) {
      if (!packageName.startsWith('@deepseek-ai/dsh-')) continue;
      pins.set(`${section}.${packageName}`, version);
    }
  }
  assert.ok(pins.size >= 15, `expected the dsh host packages to be pinned, saw ${pins.size}`);
  const baselines = new Set(pins.values());
  assert.equal(baselines.size, 1,
    `every @deepseek-ai/dsh-* must pin one baseline, saw ${[...baselines].join(' / ')}: `
    + [...pins].filter(([, version]) => version !== [...baselines][0]).map(([key]) => key).join(', '));
  const [baseline] = [...baselines];
  assert.match(baseline, /^\d+\.\d+\.\d+(-[0-9a-z.]+)?$/, 'an exact version, never a range: a range silently accepts an untested host');

  // These five are the peer contract the host enforces before it will load us.
  for (const name of ['agent', 'agent-preset-registry', 'session', 'session-title', 'llm']) {
    assert.equal(manifest.peerDependencies[`@deepseek-ai/dsh-${name}`], baseline);
    assert.equal(manifest.dependencies[`@deepseek-ai/dsh-${name}`], undefined, 'a bundled copy would shadow the host');
  }
  assert.equal(manifest.devDependencies['@deepseek-ai/cordis'], '4.0.5');
  assert.equal(manifest.peerDependencies['@deepseek-ai/cordis'], '~4.0.5');
});

test('package.json and package-lock.json carry the same release version', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'));

  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages?.['']?.version, manifest.version);
});

test('test runner selects the Node 22 isolation spelling before running the suite', () => {
  const runner = readFileSync(new URL('../../scripts/test.mjs', import.meta.url), 'utf8');
  assert.match(runner, /nodeMajor === 22\s*\?\s*['"]--experimental-test-isolation=none['"]/);
  assert.doesNotMatch(runner, /result\.status\s*===\s*9/);
});

test('release gate installs the packed tarball and runs both integration lanes', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const gate = readFileSync(new URL('../../scripts/release-package-test.mjs', import.meta.url), 'utf8');
  assert.equal(manifest.scripts['test:release'], 'node scripts/release-package-test.mjs');
  assert.match(gate, /pack\.filename/);
  assert.match(gate, /dsh-host\.test\.mjs/);
  assert.match(gate, /dsh-cli\.test\.mjs/);
});

test('current README stays aligned with the shipped MCP surface', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');

  // The README's version claim must track the manifest, and its tool-count
  // claims must track the frozen wire — the literal list, never src/.
  // Since 0.9.0 there are two true counts: the default surface and the ceiling.
  assert.match(readme, new RegExp(`v${manifest.version.replaceAll('.', '\\.')}`));
  assert.match(readme, new RegExp(`\\b${CORE_TOOL_NAMES.length}\\b`), 'README must state the core count');
  assert.match(readme, new RegExp(`\\b${FROZEN_TOOL_NAMES.length}\\b`), 'README must state the full count');
  assert.match(readme, /surface/, 'README must document the surface switch');
});

test('startHttpServer.close stops accepting connections', async () => {
  const port = await freePort();
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const handle = await startHttpServer(
    () => createMcpServer({}, { resultMaxChars: 100, resultMaxItems: 10, sessionMaxItems: 5, sessionMaxChars: 100 }, log),
    { host: '127.0.0.1', port },
    log,
  );
  try {
    const status = await waitListening(handle.port);
    assert.equal(typeof status, 'number');
    await handle.close();
    await waitClosed(handle.port);
  } catch (error) {
    try { await handle.close(); } catch { /* already closed or failed to start */ }
    throw error;
  }
});

test('apply effect disposer waits for HTTP close', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-bridge-apply-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const port = await freePort();
  const { ctx, disposers } = pluginCtx();
  try {
    apply(ctx, {
      transport: 'http',
      host: '127.0.0.1',
      port,
      logLevel: 'error',
    });
    assert.ok(disposers.length >= 1);
    await waitListening(port);
    for (const disposer of [...disposers].reverse()) {
      await disposer();
    }
    await waitClosed(port);
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});
