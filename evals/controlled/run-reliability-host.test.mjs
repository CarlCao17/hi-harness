import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { createChatClient } from '../../packages/client-sdk/dist/index.js';
import { compileConversationContext } from '../../packages/context/dist/index.js';

const password = 'Synthetic RUN suite password';
const terminal = ['succeeded', 'failed', 'cancelled'];
const fixtureScript = fileURLToPath(new URL('./run-reliability-codex.mjs', import.meta.url));

async function archive(id, details) {
  if (process.env.HH_EVAL_EVIDENCE)
    await writeFile(
      join(process.env.HH_EVAL_EVIDENCE, id + '.json'),
      JSON.stringify(details, null, 2) + '\n',
    );
}

async function eventually(label, read, accept, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs;
  do {
    const value = await read();
    if (accept(value)) return value;
    await delay(25);
  } while (performance.now() < deadline);
  assert.fail('Timed out collecting evidence: ' + label);
}

async function fixture(t, dependencies = {}, extraProfiles = []) {
  const root = await mkdtemp(join(tmpdir(), 'hh-eval-run-'));
  const profiles = join(root, 'profiles.json');
  const wire = join(root, 'wire.jsonl');
  let service;
  t.after(async () => {
    try {
      await Promise.all(
        ['A', 'B'].map((id) => writeFile(join(root, 'finish-PUBLIC-RUN-02-' + id), '')),
      );
      await delay(150);
      await service?.stop();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  });
  await writeFile(wire, '');
  await writeFile(
    profiles,
    JSON.stringify({
      sessions: { main: { toolNames: ['goals_list'] } },
      profiles: [
        {
          profileId: 'codex',
          kind: 'codex',
          cwd: root,
          codexHome: join(root, 'codex-home'),
          command: process.execPath,
          commandArgs: [fixtureScript, root],
        },
        ...extraProfiles.map((profile) => ({ cwd: root, ...profile })),
      ],
    }),
  );
  service = await startRuntimeService(
    readConfig(
      {},
      {
        version: 1,
        logLevel: 'silent',
        gateway: { host: '127.0.0.1', port: 0 },
        storage: { dataRoot: root },
        runtimeConfigPath: profiles,
        agent: { config: { workspace: join(root, 'agents') } },
        accounts: [
          {
            tenantId: 'local',
            accountId: 'bootstrap',
            token: 'run-eval-isolated-local-token-at-least-32',
          },
        ],
      },
    ),
    dependencies,
  );
  async function request(path, token, method = 'GET', body) {
    const response = await fetch(service.url + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, value: await response.json() };
  }
  async function account(name) {
    const login = await request('/v1/auth/register', undefined, 'POST', {
      username: name + '@example.invalid',
      password,
    });
    assert.equal(login.status, 200, JSON.stringify(login.value));
    const { token, account } = login.value;
    const client = createChatClient({
      async request(path, method, body) {
        const response = await request(path, token, method, body);
        if (response.status >= 400)
          throw Object.assign(new Error(JSON.stringify(response.value)), {
            status: response.status,
          });
        return response.value;
      },
    });
    return { token, accountId: account.accountId, client };
  }
  return {
    root,
    request,
    account,
    wire: async () =>
      (await readFile(wire, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse),
    signal: (name) => writeFile(join(root, name), ''),
  };
}

async function start(client, chatId, marker) {
  await client.send(chatId, marker, marker);
  return eventually(
    marker + ' running',
    () => client.get(chatId),
    (chat) => chat.status === 'running' && chat.runId,
  );
}

test(
  'PUBLIC-RUN-02: account logout ends its live Run and freezes usage while the other account proceeds',
  { timeout: 22_000 },
  async (t) => {
    const f = await fixture(t);
    const a = await f.account('run02-a');
    const b = await f.account('run02-b');
    const witnessLogin = await f.request('/v1/auth/login', undefined, 'POST', {
      username: 'run02-a@example.invalid',
      password,
    });
    assert.equal(witnessLogin.status, 200);
    const aReader = witnessLogin.value.token;
    const chats = await Promise.all([a.client.main('codex'), b.client.main('codex')]);
    const [aRun, bRun] = await Promise.all([
      start(a.client, chats[0].conversationId, 'PUBLIC-RUN-02-A'),
      start(b.client, chats[1].conversationId, 'PUBLIC-RUN-02-B'),
    ]);
    const run = (token, chat) =>
      f.request('/v1/chat/conversations/' + chat.conversationId + '/runs/' + chat.runId, token);
    const date = new Date().toISOString().slice(0, 10);
    const usage = async (token, chat, runId) => {
      const result = await f.request('/v1/model-usage/operations', token, 'POST', {
        startDate: date,
        endDate: date,
        utcOffsetMinutes: 0,
        sessionId: chat.conversationId,
      });
      assert.equal(result.status, 200, JSON.stringify(result.value));
      return result.value.items.find((item) => item.id === 'run:' + runId);
    };
    const total = (value) => value?.usage && value.usage.inputTokens + value.usage.outputTokens;
    const before = {
      a: (await run(aReader, aRun)).value,
      b: (await run(b.token, bRun)).value,
      aUsage: await eventually(
        'A initial usage',
        () => usage(aReader, aRun, aRun.runId),
        (value) => total(value) === 11,
      ),
      bUsage: await eventually(
        'B initial usage',
        () => usage(b.token, bRun, bRun.runId),
        (value) => total(value) === 11,
      ),
    };
    const logout = {
      startedAt: Date.now(),
      ...(await f.request('/v1/auth/logout', a.token, 'POST', {})),
      endedAt: Date.now(),
    };
    const revoked = (await run(a.token, aRun)).status;
    await Promise.all([f.signal('sample-PUBLIC-RUN-02-A'), f.signal('sample-PUBLIC-RUN-02-B')]);
    await eventually(
      'B post-logout usage',
      () => usage(b.token, bRun, bRun.runId),
      (value) => total(value) === 22,
    );
    await f.signal('finish-PUBLIC-RUN-02-B');
    const control = await eventually(
      'B terminal',
      () => b.client.get(bRun.conversationId),
      (chat) => terminal.includes(chat.status),
    );
    await delay(Math.max(0, 2500 - (Date.now() - logout.endedAt)));
    const after = {
      sealedAt: Date.now(),
      a: (await run(aReader, aRun)).value,
      b: (await run(b.token, bRun)).value,
      aUsage: await usage(aReader, aRun, aRun.runId),
      bUsage: await usage(b.token, bRun, bRun.runId),
      crossAccountStatus: (await run(b.token, aRun)).status,
    };
    await archive('PUBLIC-RUN-02', {
      accounts: [a.accountId, b.accountId],
      runIds: [aRun.runId, bRun.runId],
      logout,
      revoked,
      before,
      after,
      wire: await f.wire(),
    });
    assert.equal(logout.status, 200);
    assert.equal(revoked, 401);
    assert.equal(after.crossAccountStatus, 404);
    assert.equal(control.runId, bRun.runId);
    assert.equal(control.status, 'succeeded');
    assert.equal(total(after.bUsage), 22);
    assert.deepEqual(
      {
        cancelled: after.a.status === 'cancelled',
        totalTokens: total(after.aUsage),
      },
      { cancelled: true, totalTokens: total(before.aUsage) },
    );
  },
);

test(
  'PUBLIC-RUN-03: native startup and context faults are distinguished, then the same Main can run again',
  { timeout: 22_000 },
  async (t) => {
    const observations = [];
    let failContext = false;
    const f = await fixture(
      t,
      {
        context: {
          compile(context, input) {
            if (failContext) throw new Error('Synthetic PUBLIC-RUN-03 context unavailable');
            return compileConversationContext(context, input);
          },
        },
        onRuntimeError(context, { runtime, scene, error }) {
          observations.push({
            requestId: context.requestId,
            traceId: context.traceId,
            runtime,
            scene,
            message: error.message,
          });
        },
      },
      [{ profileId: 'broken', kind: 'codex', command: '/nonexistent/hh-run03-codex' }],
    );
    const { client } = await f.account('run03');
    const first = await client.main('codex');
    const active = await start(client, first.conversationId, 'PUBLIC-RUN-03-TASK');
    const valid = await eventually(
      'healthy terminal',
      () => client.run(first.conversationId, active.runId),
      (run) => run.status === 'succeeded',
    );
    failContext = true;
    await client.send(first.conversationId, 'PUBLIC-RUN-03-TASK', 'run03-context');
    const failed = await eventually(
      'context fault terminal',
      () => client.get(first.conversationId),
      (chat) =>
        chat.status === 'failed' &&
        observations.some((entry) => entry.scene === 'conversation.prepare'),
    );
    const wireAfterFault = await f.wire();
    failContext = false;
    const startup = await f.account('run03-startup');
    const draft = await startup.client.main('codex');
    const path = '/v1/chat/conversations/' + draft.conversationId + '/runtime';
    const selection = await f.request(path, startup.token, 'POST', {
      profileId: 'broken',
      model: null,
    });
    assert.equal(selection.status, 200, 'Staging the selection must defer native initialization');
    const launch = await f.request(path, startup.token, 'POST', {
      profileId: 'broken',
      permission: 'auto',
    });
    const launchObservations = [...observations];
    await f.signal('reject-authorization');
    await client.send(first.conversationId, 'PUBLIC-RUN-03-TASK', 'run03-authorization');
    const unauthorized = await eventually(
      'authorized executor received a synthetic model 401',
      () => client.get(first.conversationId),
      (chat) => chat.status === 'failed' && chat.failureReason === 'model_authorization_failed',
    );
    const rejectedRun = await client.run(first.conversationId, unauthorized.runId);
    await rm(join(f.root, 'reject-authorization'));
    const next = await start(client, first.conversationId, 'PUBLIC-RUN-03-RECOVERY');
    const recovered = await eventually(
      'next Run terminal',
      () => client.run(first.conversationId, next.runId),
      (run) => run.status === 'succeeded',
    );
    await archive('PUBLIC-RUN-03', {
      active,
      valid,
      failed,
      selection,
      launch,
      rejectedRun,
      observations,
      wireAfterFault,
      recovered,
      wire: await f.wire(),
    });
    assert.equal(wireAfterFault.filter((row) => row.method === 'turn/start').length, 1);
    assert.equal(failed.runId, undefined);
    assert.ok(launch.status >= 400);
    assert.ok(
      launchObservations.some(
        (row) =>
          row.runtime === 'codex' &&
          row.scene === 'conversation.initialize' &&
          row.message.includes('ENOENT'),
      ),
    );
    assert.equal(rejectedRun.status, 'failed');
    assert.equal(rejectedRun.failureReason, 'model_authorization_failed');
    assert.ok(
      observations.some(
        (row) =>
          row.scene === 'runtime.execute' && row.message.includes('runId=' + rejectedRun.runId),
      ),
    );
    assert.notEqual(recovered.runId, rejectedRun.runId);
  },
);

test(
  'PUBLIC-RUN-06: resolve a tool Span to the submitted Turn and independently read its durable Run',
  { timeout: 15_000 },
  async (t) => {
    const f = await fixture(t);
    const { client, token: ownerToken } = await f.account('run06');
    const main = await client.main('codex');

    const { token } = await f.account('run06-other');
    const input = await client.send(main.conversationId, 'PUBLIC-RUN-06-TASK', 'run06-input');
    const completed = await eventually(
      'Run terminal',
      () => client.get(main.conversationId),
      (chat) =>
        chat.runs?.some((run) => run.trigger.kind === 'human' && terminal.includes(run.status)),
    );
    const tree = await eventually(
      'completed Turn and tool spans',
      () => client.listDebugTraces(),
      (groups) =>
        groups.some(
          ({ spans }) =>
            spans.some((span) => span.name === 'harness.tool') &&
            spans.some((span) => span.name === 'conversation.turn'),
        ),
    );
    const wire = await f.wire();
    const native = wire.find((row) => row.method === 'turn/start');
    const trace = tree.find(({ spans }) =>
      spans.some((span) => span.attributes['hh.tool.call.id'] === 'goals-' + native.id),
    );
    const human = completed.runs.find((run) => run.trigger.kind === 'human');
    const run = await client.run(main.conversationId, human.runId);
    const turnRead = await f.request('/v1/runs/' + run.runId, ownerToken);
    const denied = (await f.request('/v1/debug/traces')).status;
    const foreign = (await f.request('/v1/debug/traces', token)).value;
    const foreignAccess = (
      await f.request('/v1/chat/conversations/' + main.conversationId + '/runs/' + run.runId, token)
    ).status;
    await archive('PUBLIC-RUN-06', {
      input,
      trace,
      run,
      turnRead,
      denied,
      foreign,
      foreignAccess,
      wire,
    });
    const tool = trace.spans.find((span) => span.name === 'harness.tool');
    const byId = new Map(trace.spans.map((span) => [span.spanId, span]));
    const lineage = [];
    for (let span = tool; span; span = byId.get(span.parentId)) lineage.push(span);
    const turn = lineage.find((span) => span.name === 'conversation.turn');
    assert.equal(tool.attributes['hh.tool.name'], 'goals_list');
    assert.ok(lineage.some((span) => span.name === 'conversation.execution.submit'));
    assert.ok(
      lineage.some(
        (span) => span.name === 'harness.run' && span.attributes['hh.outcome'] === 'completed',
      ),
    );
    const nativeSpan = trace.spans.find((span) => span.name === 'harness.native.run');
    assert.equal(nativeSpan.attributes['hh.native.run.id'], native.id);
    assert.equal(nativeSpan.attributes['hh.native.session.id'], native.threadId);
    assert.ok(
      run.messages.some((message) =>
        message.content.some(
          (part) =>
            part.type === 'tool_result' &&
            part.callId === tool.attributes['hh.tool.call.id'] &&
            !part.isError,
        ),
      ),
    );
    assert.ok(trace.spans.some((span) => span.name === 'conversation.queue.wait'));
    assert.ok(trace.spans.some((span) => span.name === 'conversation.chat.append'));
    assert.equal(turnRead.status, 200);
    assert.equal(turnRead.value.runId, run.runId);
    assert.equal(turnRead.value.state, 'succeeded');
    assert.equal(turn.attributes['hh.conversation.id'], main.conversationId);
    assert.equal(turn.attributes['hh.turn.id'], turnRead.value.turnId);
    assert.equal(run.trigger.kind, 'human');
    assert.equal(
      run.trigger.messageId,
      input.messages.find((message) => message.role === 'user').id,
    );
    assert.equal(run.status, 'succeeded');
    assert.ok(
      run.messages.some(
        (message) =>
          message.phase === 'final_answer' &&
          message.content.some(
            (content) => content.text === 'PUBLIC-RUN-06 synthetic tool completed',
          ),
      ),
    );
    assert.equal(denied, 401);
    assert.ok(foreign.every((group) => group.traceId !== trace.traceId));
    assert.equal(foreignAccess, 404);
    assert.ok(
      wire.some(
        (row) =>
          row.method === 'item/tool/receipt' &&
          row.callId === tool.attributes['hh.tool.call.id'] &&
          row.success,
      ),
    );
  },
);
