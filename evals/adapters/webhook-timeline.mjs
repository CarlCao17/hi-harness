import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createChatClient } from '@hi-harness/client-sdk';
import { collectCorrelatedUsage, recordRun } from './run-trace.mjs';
import { transport } from './transport.mjs';

const terminalRun = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'budget_exhausted',
  'unknown_outcome',
]);

async function collectAllTasks(chat) {
  const items = [];
  const seen = new Set();
  let cursor;
  do {
    const page = await chat.allTasks(cursor, 100);
    items.push(...page.items);
    cursor = page.nextCursor;
    assert.ok(!cursor || !seen.has(cursor), 'Repeated task pagination cursor');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return items;
}

async function openPublicWebhook(chat, trace) {
  const { applications } = await chat.channelApplications({ search: 'webhook' });
  const app = applications.find((entry) => entry.pluginId === 'webhook');
  assert.ok(app, 'Public Webhook channel application must be available');
  const { connectionId } = await chat.addChannel(app, { name: 'Synthetic evaluation events' });
  const { url } = await chat.channelIngressUrl(connectionId);
  const target = new URL(url);
  assert.equal(target.hostname, '127.0.0.1', 'Webhook ingress must bind loopback');
  trace('channel.connected', { stage: 'event-route', source: 'webhook', target: connectionId });
  return {
    connectionId,
    async send(body, signal) {
      const signals = [AbortSignal.timeout(8000)];
      if (signal) signals.unshift(signal);
      const response = await fetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.any(signals),
        redirect: 'error',
      });
      assert.ok(response.ok, `Synthetic Webhook ingress HTTP ${response.status}`);
      const [receipt] = await response.json();
      assert.equal(receipt.status, 'persisted', 'Webhook event must persist on ingress');
      const record = await chat.event(receipt.eventId);
      const requestId = connectionId + ':' + body.event_id;
      assert.equal(record.received.event.request_id, requestId);
      return {
        eventId: receipt.eventId,
        status: receipt.status,
        requestId,
        receivedAt: record.received.receive_timestamp,
      };
    },
  };
}

export async function execute(handle, input, { window, signal, capture, trace }) {
  const api = transport(handle);
  const chat = createChatClient(api);
  const startDate = new Date().toISOString().slice(0, 10);

  if (typeof input.userProfile === 'string' && input.userProfile.trim()) {
    await chat.saveMemory('user', input.userProfile);
    trace('memory.written', { stage: 'event-route', source: 'user-profile' });
  }

  const main = await chat.main(handle.profileId);
  const goals = {};
  const conversations = { main: main.conversationId };
  const aliasByConversation = { [main.conversationId]: 'main' };
  const aliasByGoalId = {};

  for (const { alias, title, description, rules = [] } of input.goals ?? []) {
    const created = await chat.followGoal({ title, description, rules });
    const goalChat = await chat.goalConversation(created.goalId, handle.profileId);
    goals[alias] = created.goalId;
    aliasByGoalId[created.goalId] = alias;
    conversations[alias] = goalChat.conversationId;
    aliasByConversation[goalChat.conversationId] = alias;
    trace('goal.created', {
      stage: 'event-route',
      source: 'setup',
      goalId: created.goalId,
      target: alias,
    });
  }

  let originalTask = null;
  if (input.seedTask) {
    const targetGoalId = goals[input.seedTask.goalAlias];
    assert.ok(targetGoalId, 'Unknown seedTask goalAlias');
    await chat.createTask(targetGoalId, {
      worker: input.seedTask.worker ?? 'agent',
      title: input.seedTask.title,
      description: input.seedTask.description,
      doneWhen: [],
      dependsOn: [],
    });
    const seeded = await collectAllTasks(chat);
    assert.equal(seeded.length, 1, 'Expected exactly one seeded Task');
    originalTask = seeded[0];
    trace('task.seeded', {
      stage: 'task',
      goalId: targetGoalId,
      taskId: originalTask.taskId,
      revision: originalTask.revision,
    });
  }

  if (input.observeHandoff) {
    await api.request('/v1/background-budget', 'POST', { limit: null, remindersEnabled: false });
    await api.request('/v1/outputs/settings', 'POST', {
      quietEnabled: false,
      cooldownMinutes: 0,
      dailyLimit: 10,
    });
  }

  const webhook = await openPublicWebhook(chat, trace);
  const events = [];
  const maxDetailAttempts = input.maxDetailAttempts ?? 3;
  const detailTimeoutMs = input.detailTimeoutMs ?? 4000;
  const recordedRuns = new Map();
  const observedRunStates = new Map();
  let anchorMs = null;

  for (const [index, step] of input.timeline.entries()) {
    if (anchorMs !== null && step.offsetMs > 0) {
      const waitMs = anchorMs + step.offsetMs - performance.now();
      if (waitMs > 0) await delay(waitMs, undefined, { signal });
    }
    const eventKey = step.eventKey ?? `step-${index + 1}`;
    const sourceEventId = `${eventKey}-${index + 1}`;
    const receipt = await webhook.send({ event_id: sourceEventId, text: step.text }, signal);
    if (anchorMs === null) anchorMs = performance.now();
    trace('event.ingested', {
      stage: 'event-route',
      eventId: receipt.eventId,
      requestId: receipt.requestId,
      status: receipt.status,
    });
    events.push({
      eventKey,
      text: step.text,
      receipt,
      decided: false,
      evaluation: null,
      delivery: null,
      batch: null,
      decisionRequest: null,
    });
    capture({
      conversations,
      originalTask,
      events: events.map(({ eventKey: k, receipt: r }) => ({ eventKey: k, receipt: r })),
      complete: false,
      completeByStage: { 'event-route': false, task: false },
    });
  }

  const startedAt = anchorMs ?? performance.now();
  const recordedBatches = new Set();

  async function pollOnce() {
    for (const entry of events) {
      if (!entry.decided) {
        const record = await chat.event(entry.receipt.eventId);
        if (record.evaluation?.status === 'decided') {
          entry.decided = true;
          entry.evaluation = record.evaluation;
          entry.delivery = record.delivery ?? null;
          const batchId = record.evaluation.batchId;
          for (const decision of record.evaluation.decisions ?? []) {
            const targetAlias =
              decision.target.type === 'main_session'
                ? 'main'
                : (aliasByGoalId[decision.target.id] ?? decision.target.id);
            trace('route.decision', {
              stage: 'event-route',
              eventId: entry.receipt.eventId,
              requestId: entry.receipt.requestId,
              ...(batchId && { batchId }),
              target: targetAlias,
              action: decision.tag,
            });
          }
          if (batchId && !recordedBatches.has(batchId)) {
            recordedBatches.add(batchId);
            try {
              entry.batch = await chat.eventBatch(batchId);
            } catch {
              entry.batch = null;
            }
            try {
              entry.decisionRequest = await chat.eventRequest(entry.receipt.eventId, batchId);
            } catch {
              entry.decisionRequest = null;
            }
          }
        }
      }
    }

    const snapshots = {};
    for (const [alias, conversationId] of Object.entries(conversations)) {
      const snap = await chat.get(conversationId);
      snapshots[alias] = snap;
      for (const run of snap.runs ?? []) {
        const stateKey = JSON.stringify([
          run.runId,
          run.status,
          run.toolCalls,
          run.failedToolCalls,
        ]);
        if (observedRunStates.get(run.runId) !== stateKey) {
          observedRunStates.set(run.runId, stateKey);
          trace('run.observed', {
            conversationId,
            runId: run.runId,
            ...(run.sessionId && { sessionId: run.sessionId }),
            ...(run.trigger?.kind && { triggerKind: run.trigger.kind }),
            status: run.status,
            toolCalls: run.toolCalls,
            failedToolCalls: run.failedToolCalls,
            sourceTime: run.endedAt ?? run.startedAt,
          });
        }
        // Incrementally read back every completed Run right away, retrying transient read
        // failures within a bounded budget instead of caching null permanently.
        if (run.endedAt) {
          const existing = recordedRuns.get(run.runId);
          const needsDetail = !existing || existing.detailState === 'pending';
          if (needsDetail) {
            const attempts = (existing?.attempts ?? 0) + 1;
            const detail = await recordRun(
              handle,
              { conversationId, triggerKind: 'any' },
              run,
              trace,
              { timeoutMs: detailTimeoutMs },
            );
            const detailState = detail
              ? 'loaded'
              : attempts < maxDetailAttempts
                ? 'pending'
                : 'unavailable';
            recordedRuns.set(run.runId, {
              alias,
              conversationId,
              summary: run,
              detail,
              attempts,
              detailState,
              endedObservedAt: existing?.endedObservedAt ?? performance.now(),
            });
          } else {
            existing.summary = run;
          }
        }
      }
    }
    return snapshots;
  }

  let latestSnapshots = {};
  while (performance.now() - startedAt < window.observeUntilMs) {
    latestSnapshots = await pollOnce();
    const allDecided = events.every((e) => e.decided);
    const activeRuns = Object.values(latestSnapshots).flatMap((snap) =>
      (snap.runs ?? []).filter((r) => !terminalRun.has(r.status) && !r.endedAt),
    );
    const expectedCountByAlias = new Map();
    for (const e of events) {
      for (const d of e.evaluation?.decisions ?? []) {
        if (d.tag !== 'do') continue;
        const alias =
          d.target.type === 'main_session' ? 'main' : (aliasByGoalId[d.target.id] ?? null);
        if (alias) expectedCountByAlias.set(alias, (expectedCountByAlias.get(alias) ?? 0) + 1);
      }
    }
    const allDeliveredRunsObserved =
      allDecided &&
      [...expectedCountByAlias.entries()].every(
        ([alias, expectedCount]) =>
          (latestSnapshots[alias]?.runs ?? []).filter(
            (r) => r.trigger?.kind === 'event' && Boolean(r.endedAt),
          ).length >= expectedCount,
      );

    const anyPendingDetails = [...recordedRuns.values()].some((r) => r.detailState === 'pending');

    if (allDeliveredRunsObserved && activeRuns.length === 0 && !anyPendingDetails) {
      if (!input.observeHandoff) break;
      // In handoff mode, wait for bounded detail resolution; never treat unavailable detail as silence.
      const releaseRuns = (latestSnapshots.release?.runs ?? []).filter(
        (r) => r.trigger?.kind === 'event' && r.endedAt,
      );
      const goalRun = releaseRuns[0];
      const goalRecord = goalRun ? recordedRuns.get(goalRun.runId) : null;
      if (goalRecord?.detailState === 'unavailable') break;
      const goalDetail = goalRecord?.detail ?? null;
      const calledNotify = (goalDetail?.messages ?? []).some((m) =>
        m.content.some((c) => c.type === 'tool_call' && c.name === 'goals_notify'),
      );
      if (!calledNotify) {
        const quietSettleMs = Math.min(window.observeUntilMs, input.quietSettleMs ?? 1500);
        const settledSince = goalRecord?.endedObservedAt ?? startedAt;
        if (performance.now() - settledSince >= quietSettleMs) break;
      } else {
        const mainSessionDone = (latestSnapshots.main?.runs ?? []).some(
          (r) =>
            r.trigger?.kind === 'session' &&
            r.trigger.runId === goalRun.runId &&
            Boolean(r.endedAt),
        );
        if (mainSessionDone) break;
      }
    }
    await delay(250, undefined, { signal });
  }

  latestSnapshots = await pollOnce();
  const tasks = await collectAllTasks(chat);
  const latencyMs = performance.now() - startedAt;
  const allDecided = events.every((e) => e.decided);
  const anyPendingRuns = Object.values(latestSnapshots).some((snap) =>
    (snap.runs ?? []).some((r) => !terminalRun.has(r.status) && !r.endedAt),
  );
  const missingDetails = [...recordedRuns.values()].some((r) => r.detailState !== 'loaded');
  const detailsRequired = Boolean(input.observeHandoff);
  const inconclusiveDetail = detailsRequired && missingDetails;

  trace('tasks.read', {
    stage: 'task',
    count: tasks.length,
    latencyMs,
    onTime: latencyMs <= window.deadlineMs,
    complete: !anyPendingRuns && !inconclusiveDetail,
  });

  const mainMessages = (latestSnapshots.main?.messages ?? []).map((m) => ({
    id: m.id,
    role: m.role,
    sourceRef: m.sourceRef ?? null,
    text: m.text ?? '',
    createdAt: m.createdAt,
  }));

  const runsByAlias = Object.fromEntries(
    Object.keys(conversations).map((alias) => [
      alias,
      (latestSnapshots[alias]?.runs ?? []).map((r) => ({
        ...r,
        detail: recordedRuns.get(r.runId)?.detail ?? null,
        detailState: recordedRuns.get(r.runId)?.detailState ?? 'pending',
      })),
    ]),
  );

  const complete = allDecided && !anyPendingRuns && !inconclusiveDetail;
  const observation = {
    conversations,
    aliasByGoalId,
    originalTask,
    events: events.map((e) => ({
      eventKey: e.eventKey,
      text: e.text,
      receipt: e.receipt,
      decided: e.decided,
      evaluation: e.evaluation,
      delivery: e.delivery,
      batch: e.batch,
      hasDecisionRequest: Boolean(e.decisionRequest),
    })),
    runsByAlias,
    tasks,
    mainMessages,
    latencyMs,
    onTime: latencyMs <= window.deadlineMs,
    complete,
    ...(inconclusiveDetail && { reason: 'run_detail_unavailable' }),
    completeByStage: {
      'event-route': allDecided,
      task: complete,
      ...(input.observeHandoff && { notification: complete }),
    },
  };
  capture(observation);

  const usage = await collectCorrelatedUsage(
    chat,
    {
      startDate,
      runIds: [...recordedRuns.keys()],
      includeDecision: true,
    },
    trace,
  );
  return { observation, usage };
}
