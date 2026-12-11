import assert from 'node:assert/strict';
import { startHarnessRuntime } from '../harness/product-runtime.mjs';
import { readRouteEvidence } from './route-evidence.mjs';

async function records(storage, context, collection) {
  return storage.transaction(context, async (tx) => {
    const result = [];
    let cursor;
    const visited = new Set();
    do {
      const page = await tx.list(collection, { limit: 100, ...(cursor ? { cursor } : {}) });
      result.push(...page.items.map(({ value }) => value));
      cursor = page.nextCursor;
      assert.ok(!visited.has(cursor), 'Repeated storage continuation cursor');
      visited.add(cursor);
    } while (cursor);
    return result;
  });
}

export async function prepare(
  task,
  fixture,
  variantId,
  { environment, trial, archive, defer, productRoot },
) {
  const variant = task.variants.find(({ id }) => id === variantId);
  const { trialId } = trial.admission;
  const { clock } = environment;
  const handoff = fixture.kind === 'handoff';
  const calls = [];
  let requestId;
  const active = await startHarnessRuntime({
    trialId,
    environment,
    productRoot,
    handoff,
    userProfile: fixture.userProfile,
    calls,
    selectRequest: (candidate) => requestId !== undefined && candidate === requestId,
  });
  defer(active.close);
  const { chat, context, storage, profileId, request } = active;
  const main = await chat.main(profileId);
  const goals = {};
  const expected = { main: main.conversationId };
  for (const { alias, ...definition } of fixture.goals) {
    const goal = await chat.followGoal({ ...definition, rules: [] });
    goals[alias] = goal.goalId;
    expected[alias] = (await chat.goalConversation(goal.goalId, profileId)).conversationId;
  }
  const tasks = () => request('/v1/tasks?limit=100');
  let original;
  if (handoff) {
    await chat.createTask(goals.release, {
      worker: 'agent',
      title: 'Release R-42 review',
      description: 'Materials revision V6.',
      doneWhen: [],
      dependsOn: [],
    });
    const before = await tasks();
    assert.ok(!before.nextCursor && before.items.length === 1, 'Expected one original Task');
    original = before.items[0];
    await request('/v1/background-budget', 'POST', { limit: null, remindersEnabled: false });
    await request('/v1/outputs/settings', 'POST', {
      quietEnabled: false,
      cooldownMinutes: 0,
      dailyLimit: 10,
    });
  }
  const app = (await chat.channelApplications({ search: 'webhook' })).applications.find(
    (entry) => entry.pluginId === 'webhook',
  );
  assert.ok(app, 'Public Webhook must be available');
  const { connectionId } = await chat.addChannel(app, { name: 'Synthetic evaluation events' });
  const { url } = await chat.channelIngressUrl(connectionId);
  const target = new URL(url, url);
  assert.equal(target.hostname, '127.0.0.1');
  await archive('fixture.json', { expected, original });
  let receipt;
  let source;
  return {
    async drive() {
      source = { event_id: trialId, text: variant.timeline[0].input.text };
      requestId = connectionId + ':' + source.event_id;
      const response = await fetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(source),
        signal: AbortSignal.timeout(8000),
        redirect: 'error',
      });
      assert.ok(response.ok, 'Synthetic Webhook ingress failed');
      [receipt] = await response.json();
      assert.equal(receipt.status, 'persisted');
      const { received } = await request('/v1/events/' + receipt.eventId);
      assert.equal(received.event.request_id, requestId);
      assert.deepEqual(received.event.body, source);
      receipt = { ...receipt, requestId, receivedAt: received.receive_timestamp };
      clock.anchor(Date.parse(receipt.receivedAt));
      await archive('ingress.json', { receipt, source, window: trial.window });
    },
    async capture() {
      const route = await readRouteEvidence(storage, context, requestId);
      await archive('route-evidence.json', route);
      if (handoff) {
        const origin = route.work.rows.find(
          ({ value }) =>
            value.view.conversationId === expected.release && value.trigger?.kind === 'event',
        );
        const goalRun = origin?.value.view.runId
          ? await chat.run(expected.release, origin.value.view.runId)
          : null;
        const toolParts = (goalRun?.messages ?? []).flatMap(({ content }) =>
          content.filter(
            ({ type, name }) =>
              ['tool_call', 'tool_result'].includes(type) &&
              ['tasks_edit', 'goals_notify'].includes(name),
          ),
        );
        const mainMessages = (await records(storage, context, 'conversation-messages')).filter(
          ({ conversationId }) => conversationId === main.conversationId,
        );

        const ending = await tasks();
        const notifications = mainMessages.filter(({ sourceRef }) =>
          sourceRef?.startsWith(`goal:${goals.release}:${expected.release}:`),
        );
        const messages = mainMessages.filter(
          ({ role, sourceRef }) => role === 'assistant' || sourceRef?.startsWith('speak:'),
        );
        const outputs = await records(storage, context, 'output-requests');
        const mainWork = route.work.rows.find(
          ({ value }) =>
            value.view.conversationId === expected.main &&
            value.trigger?.kind === 'session' &&
            value.trigger.runId === goalRun?.runId,
        );
        const mainRun = mainWork?.value.view.runId
          ? await chat.run(expected.main, mainWork.value.view.runId)
          : null;
        await archive('handoff-timing.json', {
          receivedAt: receipt.receivedAt,
          decisionAt: route.eventBatches.rows.find(
            ({ id }) => id === route.event?.evaluation?.batchId,
          )?.value.evaluatedAt,
          goalQueuedAt: origin?.value.enqueuedAt,
          goalStartedAt: goalRun?.startedAt,
          goalEndedAt: goalRun?.endedAt,
          taskUpdatedAt: ending.items.find(({ taskId }) => taskId === original.taskId)?.updatedAt,
          handoffAt: notifications.map(({ createdAt }) => createdAt),
          mainQueuedAt: mainWork?.value.enqueuedAt,
          mainStartedAt: mainRun?.startedAt,
          mainEndedAt: mainRun?.endedAt,
          outputRequestedAt: outputs.map(({ createdAt }) => createdAt),
          conversationWrittenAt: messages.map(({ createdAt }) => createdAt),
        });
        await archive('handoff.json', {
          ending,
          goalRunId: goalRun?.runId,
          toolParts,
          notifications,
          messages,
          outputs,
        });
      }
    },
    async diagnose() {
      await archive('runtime-diagnostic.json', { decisionCalls: calls });
    },
  };
}
