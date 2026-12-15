import assert from 'node:assert/strict';
import { goalTaskTools } from '../harness/trial-contract.mjs';

function taskReceipts(messages) {
  const calls = new Map();
  return messages.flatMap(({ content }) =>
    content.flatMap((part) => {
      if (part.type === 'tool_call') {
        if (goalTaskTools.includes(part.name)) calls.set(part.callId, part.name);
        return [];
      }
      if (part.type !== 'tool_result' || calls.get(part.callId) !== part.name) return [];
      return [
        {
          name: part.name,
          callId: part.callId,
          accepted: !part.isError,
          taskId: part.result?.taskId,
          revision: part.result?.revision,
        },
      ];
    }),
  );
}

export async function prepare(task, fixture, variantId, { environment, trial, archive, adapter }) {
  const variant = task.variants.find(({ id }) => id === variantId);
  const { trialId } = trial.admission;
  const { clock } = environment;
  const clientMessageId = 'goal-task-' + trialId;
  const marker = 'CHANGE-' + trialId.slice(0, 8).toUpperCase();
  const { chat, profileId, observe } = adapter;
  const { storedTasks } = observe;
  await adapter.disableReminders();
  const { goalId } = await chat.followGoal({ ...fixture.goal, rules: [] });
  const session = await chat.goalConversation(goalId, profileId);
  const { conversationId } = session;
  assert.equal(session.goalId, goalId);
  assert.equal(session.purpose, 'goal');
  assert.equal(session.kind, 'codex');
  assert.equal(session.profileId, profileId);

  const seed = variant.seedTask ? await chat.createTask(goalId, fixture.seedTask) : undefined;
  const before = await storedTasks();
  assert.equal(before.length, Number(variant.seedTask));
  if (seed) assert.equal(before[0].taskId, seed.taskId);
  await archive('fixture.json', { goalId, conversationId, marker, before, profileId });

  let message;
  return {
    async drive() {
      const input = variant.timeline[0].input.text.replace('{{MARKER}}', marker);
      const returned = await chat.send(conversationId, input, clientMessageId);
      const receivedAt = Date.now();
      message = returned.messages.find((entry) => entry.clientMessageId === clientMessageId);
      assert.equal(returned.conversationId, conversationId);
      assert.equal(message?.text, input);
      assert.ok(message.id);
      clock.anchor(receivedAt);
      await archive('receipt.json', { message, conversationId, window: trial.window });
    },
    async capture() {
      const sealedAt = new Date().toISOString();
      const snapshot = await chat.get(conversationId);
      const runs = await Promise.all(
        (snapshot.runs ?? [])
          .filter(({ trigger }) => trigger?.kind === 'human' && trigger.messageId === message.id)
          .map(async ({ runId }) => {
            const { messages, ...run } = await chat.run(conversationId, runId);
            return { ...run, taskTools: taskReceipts(messages) };
          }),
      );
      const work = await observe.work(clientMessageId);
      const [gatewayTasks, tasks] = await Promise.all([observe.gatewayTasks(), storedTasks()]);
      await archive('goal-outcome.json', { sealedAt, runs, work, gatewayTasks, tasks });
    },
    async diagnose() {},
  };
}
