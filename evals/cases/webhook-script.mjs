import assert from 'node:assert/strict';
export async function prepare(task, fixture, variantId, { environment, trial, archive, adapter }) {
  const variant = task.variants.find(({ id }) => id === variantId);
  const { trialId } = trial.admission;
  const { clock } = environment;
  const handoff = fixture.kind === 'handoff';
  const { chat, profileId, calls, observe } = adapter;
  const main = await chat.main(profileId);
  const goals = {};
  const expected = { main: main.conversationId };
  for (const { alias, ...definition } of fixture.goals) {
    const goal = await chat.followGoal({ ...definition, rules: [] });
    goals[alias] = goal.goalId;
    expected[alias] = (await chat.goalConversation(goal.goalId, profileId)).conversationId;
  }
  const tasks = adapter.listTasks;
  let original;
  if (handoff) {
    await chat.createTask(goals.release, fixture.seedTask);
    const before = await tasks();
    assert.ok(!before.nextCursor && before.items.length === 1, 'Expected one original Task');
    original = before.items[0];
    await adapter.disableReminders();
    await adapter.configureOutputs({ quietEnabled: false, cooldownMinutes: 0, dailyLimit: 10 });
  }
  const webhook = await adapter.openWebhook();
  await archive('fixture.json', { expected, original });
  let receipt;
  let source;
  return {
    async drive() {
      source = { event_id: trialId, text: variant.timeline[0].input.text };
      receipt = await webhook.send(source);
      clock.anchor(Date.parse(receipt.receivedAt));
      await archive('ingress.json', { receipt, source, window: trial.window });
    },
    async capture() {
      const route = await observe.route(receipt.requestId);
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
        const mainMessages = (await observe.messages()).filter(
          ({ conversationId }) => conversationId === main.conversationId,
        );

        const ending = await tasks();
        const notifications = mainMessages.filter(({ sourceRef }) =>
          sourceRef?.startsWith(`goal:${goals.release}:${expected.release}:`),
        );
        const messages = mainMessages.filter(
          ({ role, sourceRef }) => role === 'assistant' || sourceRef?.startsWith('speak:'),
        );
        const outputs = await observe.outputs();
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
