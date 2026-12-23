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
  assert.equal(names.length, CORE_TOOL_NAMES.length);
});

test('the full surface serves every frozen name', () => {
  const server = createMcpServer({}, 'full');
  const names = Object.keys(server._registeredTools).sort();
  assert.deepEqual(names, [...FROZEN_TOOL_NAMES].sort());
  assert.equal(names.length, FROZEN_TOOL_NAMES.length);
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

test('shared DSH host contracts are never bundled; the host contract is engines.dsh', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  for (const [name] of Object.entries(manifest.dependencies ?? {})) {
    assert.ok(!name.startsWith('@deepseek-ai/dsh-'), `${name} must come from the host, not from us`);
  }
  // 0.3: `engines.dsh` is the single compatibility declaration. When it is
  // present DSH ignores every @deepseek-ai/dsh-* peer — and npm cannot resolve
  // prerelease peer RANGES (0.3.0-rc.2 is outside `>=0.2.2-rc.1 <0.4.0-0` under
  // npm's semver), so listing them as peers turns every install into ERESOLVE.
  assert.equal(typeof manifest.engines?.dsh, 'string');
  assert.ok(!Object.keys(manifest.peerDependencies ?? {}).some((name) => name.startsWith('@deepseek-ai/dsh-')),
    'dsh peers would be ignored by the host and break npm install');
  assert.equal(manifest.dependencies?.['@deepseek-ai/cordis'], undefined);
  assert.equal(typeof manifest.peerDependencies?.['@deepseek-ai/cordis'], 'string');
  assert.equal(typeof manifest.devDependencies?.['@deepseek-ai/cordis'], 'string');
});

test('package manifest pins ONE host baseline and derives engines.dsh from it', () => {
  // One exact dev baseline (the version every test and the release lane boots),
  // and an engines.dsh range anchored on that same version. A HALF bump — dev
  // at rc.N+1 while engines still starts at rc.N — is the failure that actually
  // happens, so both sides are compared here rather than a literal.
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const versions = new Set(
    Object.entries(manifest.devDependencies ?? {})
      .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
      .map(([, version]) => version));
  assert.equal(versions.size, 1, `every dev @deepseek-ai/dsh-* must pin one baseline, saw ${[...versions].join(' / ')}`);
  const [baseline] = versions;
  assert.match(baseline, /^\d+\.\d+\.\d+-rc\.\d+$/, 'the tested host baseline is an exact prerelease');

  // The tested baseline (devDependencies) may be NEWER than the declared floor
  // (engines.dsh): the running host is still 0.3.0-rc.2 while the lane boots
  // rc.4. The floor must never be above the tested baseline, and both must sit
  // on the same 0.3.0 line — a floor spanning another minor is a contract claim
  // nothing was tested for.
  const range = String(manifest.engines?.dsh ?? '');
  const parsed = /^\^(\d+)\.(\d+)\.(\d+)-rc\.(\d+)$/.exec(range);
  assert.ok(parsed, 'engines.dsh is a caret range on a prerelease');
  const base = /^(\d+)\.(\d+)\.(\d+)-rc\.(\d+)$/.exec(baseline);
  assert.deepEqual(parsed.slice(1, 4), base.slice(1, 4), 'engines.dsh floor and the tested baseline are on one line');
  assert.ok(Number(parsed[4]) <= Number(base[4]),
    `engines.dsh floor rc.${parsed[4]} is above the tested baseline rc.${base[4]}`);
  // ^0.3.0-rc.2 accepts the rc, the release, and 0.3.x — but not 0.4.0 or the
  // previous minor line: those are simply another host contract.
  assert.match(manifest.engines?.node ?? '', />=|\^|~|\d/, 'node engine declared');

  assert.equal(manifest.devDependencies['@deepseek-ai/cordis'], '4.2.1');
  assert.equal(manifest.peerDependencies['@deepseek-ai/cordis'], '>=4.2.0 <5');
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
