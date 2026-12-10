import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { configureLogging, resetLogging } from '@hh/observability';
import { loadInstalledPlugins } from '@hh/plugin-sdk';
import { closeRuntimeStorage, openRuntimeStorage, startRuntimeService } from '../dist/index.js';

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const sqliteEntry = join(repoRoot, 'plugins/storage/sqlite/dist/index.js');
const localAgentEntry = join(repoRoot, 'plugins/agent-definitions/local/dist/index.js');

async function createCatalog(rootDir) {
  const catalogPath = join(rootDir, 'plugin-catalog.json');
  await writeFile(
    catalogPath,
    JSON.stringify({
      version: 1,
      plugins: [
        {
          manifest: {
            id: 'storage-sqlite',
            kind: 'storage',
            version: '0.1.0',
            contractVersion: 1,
            implementation: 'implemented',
            name: 'SQLite Storage',
            description: 'SQLite storage',
          },
          module: sqliteEntry,
          export: 'sqliteStoragePlugin',
        },
        {
          manifest: {
            id: 'local',
            kind: 'agent-definition',
            version: '0.1.0',
            contractVersion: 1,
            implementation: 'implemented',
          },
          module: localAgentEntry,
          export: 'localAgentDefinePlugin',
        },
      ],
    }),
  );
  return loadInstalledPlugins(catalogPath, (specifier) => import.meta.resolve(specifier));
}

function makeConfig(rootDir, dataRoot, overrides = {}) {
  return {
    eventMaxAgeSeconds: 300,
    gateway: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
    accounts: [
      { tenantId: 'default', accountId: 'local-user', token: 'test-account-token-1234567890' },
    ],
    logLevel: 'info',
    databasePath: join(dataRoot, 'db', 'pa.sqlite'),
    databasePathExplicit: false,
    storage: { dataRoot },
    debugExecution: false,
    agent: {
      provider: 'local',
      config: { workspaceRoot: join(dataRoot, 'agents') },
      baseDirectory: rootDir,
    },
    plugins: {},
    models: { providers: {} },
    ...overrides,
  };
}

function captureLogs() {
  const records = [];
  configureLogging({
    level: 'info',
    sink(line) {
      const i = line.lastIndexOf('][');
      if (i === -1) return;
      try {
        records.push({ raw: line, data: JSON.parse(line.slice(i + 2, -1)) });
      } catch {}
    },
  });
  return records;
}

async function until(predicate, msg = 'condition timeout') {
  const deadline = Date.now() + 5_000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, msg);
    await delay(10);
  }
}

const stubIntegration = (resume) => () => ({
  snapshotData: {},
  tools: { list: () => [], invoke: async () => ({ content: [] }) },
  sidechatToolNames: [],
  excludedTools: () => [],
  resume,
  isIdle: () => true,
  async close() {},
});

test('deferBackgroundResume publishes connection/state before post-listen bootstrap and isolates agent errors', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-deferred-startup-ready-'));
  t.after(async () => {
    resetLogging();
    await rm(root, { recursive: true, force: true });
  });
  const dataRoot = join(root, 'data');
  const runtimeConfigPath = join(root, 'native-profiles.json');
  await writeFile(runtimeConfigPath, '{"profiles":[]}\n');
  const installed = await createCatalog(root);
  const logs = captureLogs();

  const localStarted = Promise.withResolvers();
  const releaseLocal = Promise.withResolvers();
  let resumeCalls = 0;

  const service = await startRuntimeService(makeConfig(root, dataRoot, { runtimeConfigPath }), {
    installedPlugins: installed,
    deferBackgroundResume: true,
    diagnostics: { logPath: join(root, 'runtime.log') },
    async startLocalRuntimes() {
      localStarted.resolve();
      await releaseLocal.promise;
    },
    createConversationIntegration: stubIntegration(async () => {
      resumeCalls++;
    }),
  });
  t.after(() => releaseLocal.resolve());
  t.after(() => service.stop());

  const conn = JSON.parse(await readFile(join(dataRoot, 'desktop-connection.json'), 'utf8'));
  assert.equal(conn.url, service.url);
  assert.equal(
    JSON.parse(await readFile(join(dataRoot, 'runtime-state.json'), 'utf8')).url,
    service.url,
  );
  assert.equal(
    (
      await fetch(`${service.url}/v1/agents`, {
        headers: { Authorization: 'Bearer test-account-token-1234567890' },
      })
    ).status,
    200,
  );

  await localStarted.promise;
  assert.equal(
    logs.some((e) => e.data?.phase === 'gateway_listening'),
    true,
  );
  assert.equal(
    logs.some((e) => e.data?.phase === 'post_listen_ready'),
    false,
  );

  releaseLocal.resolve();
  await until(() => logs.some((e) => e.data?.phase === 'post_listen_ready'));
  assert.ok(resumeCalls >= 1);
  assert.equal(
    JSON.parse(await readFile(join(dataRoot, 'runtime-goals.json'), 'utf8')).agentId,
    'default',
  );
});

test('resumeAgent retries blocked storage:intercept plugin, errors, and locale-change races', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-deferred-startup-resume-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, 'data');
  await mkdir(join(root, '.runtime'), { recursive: true });
  const envFile = join(root, '.runtime', 'desktop-environment.json');
  await writeFile(envFile, JSON.stringify({ interfaceLanguage: 'en' }));
  const runtimeConfigPath = join(root, 'native-profiles.json');
  await writeFile(runtimeConfigPath, '{"profiles":[]}\n');
  const installed = await createCatalog(root);

  let pluginCreates = 0;
  let resumeAttempts = 0;
  const call2Started = Promise.withResolvers();
  const releaseCall2 = Promise.withResolvers();
  const localeFlipped = Promise.withResolvers();

  const blockerPlugin = {
    grants: ['storage:intercept'],
    defaults: { enabled: true },
    definition: {
      manifest: {
        id: 'test-blocker',
        kind: 'extension',
        version: '0.1.0',
        contractVersion: 1,
        implementation: 'implemented',
        capabilities: ['storage:intercept'],
      },
      async create() {
        pluginCreates++;
        if (pluginCreates === 1) throw new Error('transient_plugin_boot_failure');
        return { async stop() {} };
      },
    },
  };

  const service = await startRuntimeService(
    makeConfig(root, dataRoot, {
      gateway: { host: '127.0.0.1', port: 0, allowedOrigins: [], allowRegistration: true },
      logLevel: 'silent',
      runtimeConfigPath,
    }),
    {
      installedPlugins: installed,
      deferBackgroundResume: true,
      plugins: [blockerPlugin],
      createAccountOpening: () => ({
        async initialize(_ctx, locale) {
          if (locale === 'zh-CN') localeFlipped.resolve();
        },
        async step() {},
      }),
      createConversationIntegration: stubIntegration(async (ctx) => {
        if (ctx.scope.accountId !== 'local-user') return;
        resumeAttempts++;
        if (resumeAttempts === 1) throw new Error('first_resume_error');
        if (resumeAttempts === 2) {
          call2Started.resolve();
          await releaseCall2.promise;
        }
      }),
    },
  );
  t.after(() => releaseCall2.resolve());
  t.after(() => service.stop());

  await until(() => pluginCreates === 1);
  await delay(25);
  assert.equal(resumeAttempts, 0);

  const authHeaders = { Authorization: 'Bearer test-account-token-1234567890' };
  const enableRes = await fetch(`${service.url}/v1/plugins/test-blocker/enable`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(enableRes.status, 200);
  assert.equal((await fetch(`${service.url}/v1/agents`, { headers: authHeaders })).ok, false);
  assert.equal(resumeAttempts, 1);

  const call2 = fetch(`${service.url}/v1/agents`, { headers: authHeaders });
  await call2Started.promise;
  await writeFile(envFile, JSON.stringify({ interfaceLanguage: 'zh-CN' }));
  const regRes = await fetch(`${service.url}/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'locale-trigger@example.com',
      password: 'Synthetic-test-password-42',
    }),
  });
  assert.equal(regRes.status, 200);
  await localeFlipped.promise;

  releaseCall2.resolve();
  assert.equal((await call2).status, 200);
  await until(() => resumeAttempts === 3, 'locale change must trigger gen-1 resume');
  assert.equal((await fetch(`${service.url}/v1/agents`, { headers: authHeaders })).status, 200);
  assert.equal(resumeAttempts, 3);
});

test('stop() aborts stalled startLocalRuntimes, rejects late control calls, and drains active resume before storage.close()', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-deferred-startup-stop-drain-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, 'data');
  const runtimeConfigPath = join(root, 'native-profiles.json');
  await writeFile(runtimeConfigPath, '{"profiles":[]}\n');
  const installed = await createCatalog(root);

  // Part 1: Stalled startLocalRuntimes receives AbortSignal, stop() does not hang, and late control calls fail closed.
  const stalledStarted = Promise.withResolvers();
  let capturedControl;
  let capturedSignal;
  const stalledService = await startRuntimeService(
    makeConfig(root, join(dataRoot, 'stalled'), { logLevel: 'silent', runtimeConfigPath }),
    {
      installedPlugins: installed,
      deferBackgroundResume: true,
      async startLocalRuntimes(control, signal) {
        capturedControl = control;
        capturedSignal = signal;
        stalledStarted.resolve();
        // Deliberately never resolves on its own to prove stop() does not hang on a stalled hook.
        await new Promise(() => {});
      },
    },
  );
  await stalledStarted.promise;
  assert.ok(capturedSignal instanceof AbortSignal);
  assert.equal(capturedSignal.aborted, false);
  await stalledService.stop();
  assert.equal(capturedSignal.aborted, true);
  assert.throws(
    () =>
      capturedControl.register({
        profileId: 'late-profile',
        kind: 'opencode',
        label: 'Late',
        driver: { kind: 'opencode', options: {} },
      }),
    /runtime_host_closed/,
  );
  await assert.rejects(
    capturedControl.connection({
      tenantId: 'default',
      accountId: 'local-user',
      agentId: 'default',
    }),
    /shutting down/i,
  );

  // Part 2: In-flight internal resume drains cleanly BEFORE storage.close().
  const drainDataRoot = join(dataRoot, 'drain');
  const opened = await openRuntimeStorage({
    dataRoot: drainDataRoot,
    exclusive: false,
    installedPlugins: installed,
  });
  t.after(() => closeRuntimeStorage(opened).catch(() => {}));

  const events = [];
  const origClose = opened.storage.close.bind(opened.storage);
  opened.storage.close = async (options) => {
    events.push('storage.close');
    return origClose(options);
  };

  const resumeStarted = Promise.withResolvers();
  const resumeRelease = Promise.withResolvers();
  const service = await startRuntimeService(
    makeConfig(root, drainDataRoot, { logLevel: 'silent', runtimeConfigPath }),
    {
      installedPlugins: installed,
      storage: opened.storage,
      deferBackgroundResume: true,
      createConversationIntegration: stubIntegration(async () => {
        events.push('resume.start');
        resumeStarted.resolve();
        await resumeRelease.promise;
        events.push('resume.finish');
      }),
    },
  );

  await resumeStarted.promise;
  const stopping = service.stop();
  await delay(25);
  assert.equal(events.includes('storage.close'), false);
  resumeRelease.resolve();
  await stopping;
  assert.deepEqual(events, ['resume.start', 'resume.finish', 'storage.close']);
});

test('localRestore failure keeps startupHold until auth retry completes full bootstrap and POST /v1/agents releases child scope', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-deferred-startup-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, 'data');
  const runtimeConfigPath = join(root, 'native-profiles.json');
  await writeFile(runtimeConfigPath, '{"profiles":[]}\n');
  const installed = await createCatalog(root);

  let restoreAttempts = 0;
  let resumedScopes = new Set();
  const firstRestoreFailed = Promise.withResolvers();
  const service = await startRuntimeService(
    makeConfig(root, dataRoot, { logLevel: 'silent', runtimeConfigPath }),
    {
      installedPlugins: installed,
      deferBackgroundResume: true,
      async startLocalRuntimes() {
        restoreAttempts++;
        if (restoreAttempts === 1) {
          firstRestoreFailed.resolve();
          throw new Error('transient_restore_error');
        }
      },
      createConversationIntegration: stubIntegration(async (context) => {
        resumedScopes.add(context.scope.agentId);
      }),
    },
  );
  t.after(() => service.stop());

  await firstRestoreFailed.promise;
  await delay(30);
  assert.equal(resumedScopes.size, 0, 'failed localRestore must not run agent resume');

  // Authenticated request triggers re-entrant full bootstrap retry.
  const headers = {
    authorization: 'Bearer test-account-token-1234567890',
    'content-type': 'application/json',
  };
  const listRes = await fetch(service.url + '/v1/agents', { headers });
  assert.equal(listRes.status, 200);
  await until(
    () => restoreAttempts >= 2 && resumedScopes.has('default'),
    'retry bootstrap completes',
  );

  // Creating a new child agent via POST /v1/agents also resumes & releases the new scope.
  const createRes = await fetch(service.url + '/v1/agents', {
    method: 'POST',
    headers,
    body: JSON.stringify({ clientAgentId: 'child-1', name: 'Child Agent' }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  await until(() => resumedScopes.has(created.agentId), 'created child agent scope resumed');
});

test('deferBackgroundResume runs channel restore concurrently in background without blocking requests or stop()', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-deferred-startup-channels-'));
  t.after(async () => {
    resetLogging();
    await rm(root, { recursive: true, force: true });
  });
  const dataRoot = join(root, 'data');
  const runtimeConfigPath = join(root, 'native-profiles.json');
  await writeFile(runtimeConfigPath, '{"profiles":[]}\n');
  const baseInstalled = await createCatalog(root);
  const logs = captureLogs();

  const opened = await openRuntimeStorage({
    dataRoot,
    exclusive: false,
    installedPlugins: baseInstalled,
  });
  t.after(() => closeRuntimeStorage(opened).catch(() => {}));

  const events = [];
  const origClose = opened.storage.close.bind(opened.storage);
  opened.storage.close = async (options) => {
    events.push('storage.close');
    return origClose(options);
  };

  const startedA = Promise.withResolvers();
  const startedB = Promise.withResolvers();
  const releaseA = Promise.withResolvers();
  const releaseB = Promise.withResolvers();
  const makeChannelFactory = (id, started, release) => ({
    id,
    pluginId: id,
    configurationOptional: true,
    async configure() {
      const manifest = {
        id,
        kind: 'channel',
        version: '0.1.0',
        contractVersion: 1,
        implementation: 'implemented',
      };
      const registration = {
        connectionId: id,
        enabledByDefault: true,
        plugin: {
          manifest,
          async create({ signal }) {
            return {
              capabilities: () => ({ ingress: [], outbound: false, resumable: true }),
              async start() {
                events.push(`${id}.start`);
                started.resolve();
                await Promise.race([
                  release.promise,
                  new Promise((resolve) =>
                    signal.addEventListener('abort', resolve, { once: true }),
                  ),
                ]);
                events.push(`${id}.end`);
                signal.throwIfAborted();
              },
              async stop() {},
            };
          },
        },
      };
      return {
        manifest,
        registration,
        async applications() {
          return { categories: [], applications: [] };
        },
        bind() {
          return registration;
        },
        async close() {},
      };
    },
  });

  const installed = {
    ...baseInstalled,
    channels: () => [
      makeChannelFactory('slow-channel-a', startedA, releaseA),
      makeChannelFactory('slow-channel-b', startedB, releaseB),
    ],
  };

  const service = await startRuntimeService(makeConfig(root, dataRoot, { runtimeConfigPath }), {
    installedPlugins: installed,
    storage: opened.storage,
    deferBackgroundResume: true,
    diagnostics: { logPath: join(root, 'runtime.log') },
    createConversationIntegration: stubIntegration(async () => {}),
  });
  t.after(async () => {
    releaseA.resolve();
    releaseB.resolve();
    await service.stop();
  });

  // Both channels must start in parallel without waiting for each other.
  await Promise.all([startedA.promise, startedB.promise]);

  // Authenticated requests and post_listen_ready must complete while both channels are still connecting.
  const res = await fetch(`${service.url}/v1/agents`, {
    headers: { Authorization: 'Bearer test-account-token-1234567890' },
  });
  assert.equal(res.status, 200);
  await until(() => logs.some((e) => e.data?.phase === 'post_listen_ready'));

  // stop() must abort and drain in-flight channel restores before closing storage.
  await service.stop();
  assert.ok(events.includes('slow-channel-a.end'));
  assert.ok(events.includes('slow-channel-b.end'));
  assert.ok(events.indexOf('slow-channel-a.end') < events.indexOf('storage.close'));
  assert.ok(events.indexOf('slow-channel-b.end') < events.indexOf('storage.close'));
});

test('deferred channel restore serializes with concurrent disconnect and isolates per-channel read failures', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-deferred-startup-restore-race-'));
  t.after(async () => {
    resetLogging();
    await rm(root, { recursive: true, force: true });
  });
  const dataRoot = join(root, 'data');
  const runtimeConfigPath = join(root, 'native-profiles.json');
  await writeFile(runtimeConfigPath, '{"profiles":[]}\n');
  const baseInstalled = await createCatalog(root);

  const opened = await openRuntimeStorage({
    dataRoot,
    exclusive: false,
    installedPlugins: baseInstalled,
  });
  t.after(() => closeRuntimeStorage(opened).catch(() => {}));

  let failFirstBrokenRead = true;
  const origTransaction = opened.storage.transaction.bind(opened.storage);
  opened.storage.transaction = async (context, fn, options) =>
    origTransaction(
      context,
      (tx) => {
        const wrappedTx = {
          ...tx,
          get: async (collection, id) => {
            if (
              failFirstBrokenRead &&
              collection === 'connections' &&
              id === JSON.stringify(['local-user', 'broken-channel'])
            ) {
              failFirstBrokenRead = false;
              throw new Error('simulated_storage_read_error');
            }
            return tx.get(collection, id);
          },
        };
        return fn(wrappedTx);
      },
      options,
    );

  const appFetchStarted = Promise.withResolvers();
  const releaseAppFetch = Promise.withResolvers();
  const healthyStarted = Promise.withResolvers();
  const raceStartCalls = [];

  const makeSimpleChannel = (id, onStart) => ({
    id,
    pluginId: id,
    configurationOptional: true,
    async configure() {
      const manifest = {
        id,
        kind: 'channel',
        version: '0.1.0',
        contractVersion: 1,
        implementation: 'implemented',
      };
      const registration = {
        connectionId: id,
        enabledByDefault: true,
        plugin: {
          manifest,
          async create() {
            return {
              capabilities: () => ({ ingress: [], outbound: false, resumable: true }),
              async start() {
                onStart?.();
              },
              async stop() {},
            };
          },
        },
      };
      return {
        manifest,
        registration,
        async applications() {
          return { categories: [], applications: [] };
        },
        bind() {
          return registration;
        },
        async close() {},
      };
    },
  });

  const makeRaceDeployment = (pluginId, appId) => ({
    id: pluginId,
    pluginId,
    configurationOptional: true,
    async configure() {
      const manifest = {
        id: pluginId,
        kind: 'channel',
        version: '0.1.0',
        contractVersion: 1,
        implementation: 'implemented',
      };
      return {
        manifest,
        async applications() {
          appFetchStarted.resolve();
          await releaseAppFetch.promise;
          return {
            categories: [],
            applications: [
              {
                applicationId: appId,
                pluginId,
                presentation: { name: 'Race App', description: 'Loaded from deployment' },
              },
            ],
          };
        },
        bind(_context, applicationId, connectionId) {
          return {
            connectionId,
            applicationId,
            plugin: {
              manifest,
              presentation: { name: applicationId },
              async create() {
                return {
                  capabilities: () => ({ ingress: [], outbound: false, resumable: true }),
                  async start() {
                    raceStartCalls.push(connectionId);
                  },
                  async stop() {},
                };
              },
            },
          };
        },
        async close() {},
      };
    },
  });

  // Seed a bound connection that needs presentation backfill and was previously connected.
  const scope = { tenantId: 'default', accountId: 'local-user', agentId: 'default' };
  const seedCtx = {
    scope,
    tenantId: 'default',
    principalId: 'local-user',
    requestId: 'seed',
  };
  await origTransaction(seedCtx, async (tx) => {
    await tx.put('connections', {
      id: JSON.stringify(['local-user', 'race-conn']),
      expectedRevision: null,
      value: {
        connectionId: 'race-conn',
        pluginId: 'race-plugin',
        applicationId: 'race-app',
        state: 'connected',
      },
    });
  });

  const installed = {
    ...baseInstalled,
    channels: () => [
      makeSimpleChannel('broken-channel'),
      makeSimpleChannel('healthy-channel', () => healthyStarted.resolve()),
      makeRaceDeployment('race-plugin', 'race-app'),
    ],
  };

  const service = await startRuntimeService(makeConfig(root, dataRoot, { runtimeConfigPath }), {
    installedPlugins: installed,
    storage: opened.storage,
    deferBackgroundResume: true,
    diagnostics: { logPath: join(root, 'runtime.log') },
    createConversationIntegration: stubIntegration(async () => {}),
  });
  t.after(async () => {
    releaseAppFetch.resolve();
    await service.stop();
  });

  // Healthy sibling channel must still connect even though broken-channel threw on storage read.
  await healthyStarted.promise;
  // Wait until race-conn restore is paused in deployment.applications() outside the lock.
  await appFetchStarted.promise;

  // User disconnects race-conn while restore is still fetching presentation.
  const disconnectRes = await fetch(`${service.url}/v1/connections/race-conn/disconnect`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-account-token-1234567890' },
  });
  assert.equal(disconnectRes.status, 200);

  // Resume restore; it must observe the fresh 'disconnected' state and NOT reconnect race-conn.
  releaseAppFetch.resolve();
  await delay(50);

  const listRes = await fetch(`${service.url}/v1/connections`, {
    headers: { Authorization: 'Bearer test-account-token-1234567890' },
  });
  assert.equal(listRes.status, 200);
  const connections = await listRes.json();
  const raceConn = connections.find((c) => c.connectionId === 'race-conn');
  const healthyConn = connections.find((c) => c.connectionId === 'healthy-channel');
  assert.equal(raceConn?.state, 'disconnected');
  assert.equal(raceStartCalls.length, 0);
  assert.equal(healthyConn?.state, 'connected');
});
