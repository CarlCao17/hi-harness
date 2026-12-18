import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createChatClient } from '@hi-harness/client-sdk';
import { recordRun } from './run-trace.mjs';

const password = 'Synthetic-RUN-suite-password-1!';
const terminal = ['succeeded', 'failed', 'cancelled', 'unknown_outcome'];

async function eventually(label, read, accept, signal, timeoutMs = 8000) {
  const deadline = performance.now() + timeoutMs;
  do {
    const value = await read();
    if (accept(value)) return value;
    await delay(25, undefined, { signal });
  } while (performance.now() < deadline);
  assert.fail('Timed out collecting host runtime evidence: ' + label);
}

function makeRawRequester(baseUrl, signal) {
  return async (path, token, method = 'GET', body) => {
    const signals = [AbortSignal.timeout(8000)];
    if (signal) signals.unshift(signal);
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any(signals),
      redirect: 'error',
    });
    const raw = await response.text();
    let value;
    try {
      value = raw ? JSON.parse(raw) : null;
    } catch {
      value = { raw };
    }
    return { status: response.status, value };
  };
}

async function registerAccount(rawRequest, name, trace) {
  const login = await rawRequest('/v1/auth/register', undefined, 'POST', {
    username: name + '@example.invalid',
    password,
  });
  assert.equal(login.status, 200, 'Account registration failed');
  const { token, account } = login.value;
  trace('account.registered', { stage: 'runtime-host', target: name });
  const client = createChatClient({
    async request(path, method, body) {
      const response = await rawRequest(path, token, method, body);
      if (response.status >= 400)
        throw Object.assign(new Error('gateway_http_' + response.status), {
          status: response.status,
        });
      return response.value;
    },
  });
  return { token, accountId: account.accountId, client };
}

async function startLiveTurn(client, conversationId, marker, signal, trace) {
  const sent = await client.send(conversationId, marker, marker);
  const msg = sent.messages.find((m) => m.clientMessageId === marker);
  trace('message.accepted', { conversationId, ...(msg?.id && { messageId: msg.id }) });
  const running = await eventually(
    marker + ' running',
    () => client.get(conversationId),
    (chat) => chat.status === 'running' && Boolean(chat.runId),
    signal,
  );
  trace('run.observed', {
    conversationId,
    runId: running.runId,
    triggerKind: 'human',
    status: 'running',
  });
  return { conversationId, runId: running.runId, messageId: msg?.id };
}

export async function execute(handle, input, { window, signal, capture, trace }) {
  const startedAt = performance.now();
  const rawRequest = makeRawRequester(handle.url, signal);

  if (input.scenario === 'logout-isolation') {
    const a = await registerAccount(rawRequest, 'run02-a', trace);
    const b = await registerAccount(rawRequest, 'run02-b', trace);
    const witnessLogin = await rawRequest('/v1/auth/login', undefined, 'POST', {
      username: 'run02-a@example.invalid',
      password,
    });
    assert.equal(witnessLogin.status, 200);
    const aWitnessToken = witnessLogin.value.token;

    const [aMain, bMain] = await Promise.all([
      a.client.main(handle.profileId),
      b.client.main(handle.profileId),
    ]);
    const [aRun, bRun] = await Promise.all([
      startLiveTurn(a.client, aMain.conversationId, 'PUBLIC-RUN-02-A', signal, trace),
      startLiveTurn(b.client, bMain.conversationId, 'PUBLIC-RUN-02-B', signal, trace),
    ]);

    const date = new Date().toISOString().slice(0, 10);
    const readRun = (token, chat) =>
      rawRequest('/v1/chat/conversations/' + chat.conversationId + '/runs/' + chat.runId, token);
    const readUsage = async (token, chat) => {
      const res = await rawRequest('/v1/model-usage/operations', token, 'POST', {
        startDate: date,
        endDate: date,
        utcOffsetMinutes: 0,
        sessionId: chat.conversationId,
      });
      assert.equal(res.status, 200);
      return res.value.items.find((item) => item.id === 'run:' + chat.runId);
    };
    const totalTokens = (op) => (op?.usage ? op.usage.inputTokens + op.usage.outputTokens : null);

    const aInitial = await eventually(
      'A initial usage',
      () => readUsage(aWitnessToken, aRun),
      (op) => totalTokens(op) === 11,
      signal,
    );
    const bInitial = await eventually(
      'B initial usage',
      () => readUsage(b.token, bRun),
      (op) => totalTokens(op) === 11,
      signal,
    );

    const logoutAt = Date.now();
    const logout = await rawRequest('/v1/auth/logout', a.token, 'POST', {});
    const revokedStatus = (await readRun(a.token, aRun)).status;
    trace('account.logout', {
      stage: 'auth-isolation',
      httpStatus: logout.status,
      code: revokedStatus,
    });

    await Promise.all([
      handle.signalDriver('sample-PUBLIC-RUN-02-A'),
      handle.signalDriver('sample-PUBLIC-RUN-02-B'),
    ]);
    await eventually(
      'B post-logout usage',
      () => readUsage(b.token, bRun),
      (op) => totalTokens(op) === 22,
      signal,
    );
    await handle.signalDriver('finish-PUBLIC-RUN-02-B');
    const bFinalSnap = await eventually(
      'B terminal',
      () => b.client.get(bRun.conversationId),
      (chat) => terminal.includes(chat.status),
      signal,
    );

    await delay(Math.max(0, 2500 - (Date.now() - logoutAt)), undefined, { signal });
    const aAfter = (await readRun(aWitnessToken, aRun)).value;
    const aAfterUsage = await readUsage(aWitnessToken, aRun);
    const bAfterUsage = await readUsage(b.token, bRun);
    const crossAccountStatus = (await readRun(b.token, aRun)).status;

    await recordRun(
      { url: handle.url, token: b.token, signal },
      { conversationId: bRun.conversationId, messageId: bRun.messageId },
      { runId: bRun.runId, toolCalls: 0 },
      trace,
    );

    const latencyMs = performance.now() - startedAt;
    const observation = {
      scenario: input.scenario,
      logoutStatus: logout.status,
      revokedStatus,
      crossAccountStatus,
      aCancelled: aAfter.status === 'cancelled',
      aTokensBefore: totalTokens(aInitial),
      aTokensAfter: totalTokens(aAfterUsage),
      bStatus: bFinalSnap.status,
      bTokensBefore: totalTokens(bInitial),
      bTokensAfter: totalTokens(bAfterUsage),
      latencyMs,
      onTime: latencyMs <= window.deadlineMs,
      complete: true,
    };
    capture(observation);
    return { observation, usage: { complete: true, operations: [] } };
  }

  if (input.scenario === 'trace-scope') {
    const owner = await registerAccount(rawRequest, 'run06-owner', trace);
    const other = await registerAccount(rawRequest, 'run06-other', trace);
    const main = await owner.client.main(handle.profileId);

    const sent = await owner.client.send(main.conversationId, 'PUBLIC-RUN-06-TASK', 'run06-input');
    const userMessage = sent.messages.find((m) => m.role === 'user');
    trace('message.accepted', {
      conversationId: main.conversationId,
      ...(userMessage?.id && { messageId: userMessage.id }),
    });

    const completed = await eventually(
      'Run terminal',
      () => owner.client.get(main.conversationId),
      (chat) =>
        Boolean(chat.runs?.some((r) => r.trigger?.kind === 'human' && terminal.includes(r.status))),
      signal,
    );
    const humanRun = completed.runs.find((r) => r.trigger?.kind === 'human');
    const runDetail = await recordRun(
      { url: handle.url, token: owner.token, signal },
      { conversationId: main.conversationId, messageId: userMessage.id },
      humanRun,
      trace,
    );

    const tree = await eventually(
      'completed Turn and tool spans',
      () => owner.client.listDebugTraces(),
      (groups) =>
        Array.isArray(groups) &&
        groups.some(
          ({ spans }) =>
            spans.some((s) => s.name === 'harness.tool') &&
            spans.some((s) => s.name === 'conversation.turn'),
        ),
      signal,
    );
    const wire = await handle.readWire();
    const nativeTurn = wire.find((row) => row.method === 'turn/start');
    const matchedGroup = tree.find(({ spans }) =>
      spans.some((s) => s.attributes?.['hh.tool.call.id'] === 'goals-' + nativeTurn?.id),
    );

    const [turnRead, unauthTraceStatus, foreignTraces, foreignRunStatus] = await Promise.all([
      rawRequest('/v1/runs/' + humanRun.runId, owner.token),
      rawRequest('/v1/debug/traces').then((r) => r.status),
      rawRequest('/v1/debug/traces', other.token).then((r) => r.value),
      rawRequest(
        '/v1/chat/conversations/' + main.conversationId + '/runs/' + humanRun.runId,
        other.token,
      ).then((r) => r.status),
    ]);

    const toolSpan = matchedGroup?.spans.find((s) => s.name === 'harness.tool');
    const byId = new Map((matchedGroup?.spans ?? []).map((s) => [s.spanId, s]));
    const lineage = [];
    for (let s = toolSpan; s; s = byId.get(s.parentId)) lineage.push(s);
    const turnSpan = lineage.find((s) => s.name === 'conversation.turn');

    trace('trace.verified', {
      stage: 'trace-isolation',
      runId: humanRun.runId,
      httpStatus: turnRead.status,
      code: foreignRunStatus,
    });

    const latencyMs = performance.now() - startedAt;
    const observation = {
      scenario: input.scenario,
      runId: humanRun.runId,
      runStatus: runDetail?.status ?? humanRun.status,
      toolSpanName: toolSpan?.attributes?.['hh.tool.name'] ?? null,
      hasSubmitSpan: lineage.some((s) => s.name === 'conversation.execution.submit'),
      hasCompletedRunSpan: lineage.some(
        (s) => s.name === 'harness.run' && s.attributes?.['hh.outcome'] === 'completed',
      ),
      turnReadOk:
        turnRead.status === 200 &&
        turnRead.value?.runId === humanRun.runId &&
        turnSpan?.attributes?.['hh.turn.id'] === turnRead.value?.turnId &&
        turnSpan?.attributes?.['hh.conversation.id'] === main.conversationId,
      unauthTraceStatus,
      foreignIsolated:
        Array.isArray(foreignTraces) &&
        foreignTraces.every((g) => g.traceId !== matchedGroup?.traceId) &&
        foreignRunStatus === 404,
      latencyMs,
      onTime: latencyMs <= window.deadlineMs,
      complete: true,
    };
    capture(observation);
    return { observation, usage: { complete: true, operations: [] } };
  }

  throw Error('Unknown runtime-host scenario: ' + input.scenario);
}
