import assert from 'node:assert/strict';
import { goalTaskTools, startHarnessRuntime } from '../harness/product-runtime.mjs';

async function collectPages(read) {
  const items = [];
  const seen = new Set();
  let cursor;
  let version;
  do {
    const page = await read(cursor);
    if (cursor) assert.equal(page.version, version, 'List changed during pagination');
    version = page.version;
    items.push(...page.items);
    cursor = page.nextCursor;
    assert.ok(!seen.has(cursor), 'Repeated storage continuation cursor');
    seen.add(cursor);
  } while (cursor);
  return items;
}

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

export async function prepare(
  task,
  fixture,
  variantId,
  { environment, trial, archive, defer, productRoot },
) {
  const variant = task.variants.find(({ id }) => id === variantId);
  const { trialId } = trial.admission;
  const { clock } = environment;
  const clientMessageId = 'goal-task-' + trialId;
  const marker = 'CHANGE-' + trialId.slice(0, 8).toUpperCase();
  const active = await startHarnessRuntime({
    trialId,
    environment,
    productRoot,
    goalTasks: true,
    userProfile: '',
    selectRequest: () => false,
    calls: [],
  });
  defer(active.close);
  const { chat, context, storage, profileId, request } = active;
  await request('/v1/background-budget', 'POST', { limit: null, remindersEnabled: false });
  const { goalId } = await chat.followGoal({ ...fixture.goal, rules: [] });
  const session = await chat.goalConversation(goalId, profileId);
  const { conversationId } = session;
  assert.equal(session.goalId, goalId);
  assert.equal(session.purpose, 'goal');
  assert.equal(session.kind, 'codex');
  assert.equal(session.profileId, profileId);

  const storedTasks = () =>
    collectPages((cursor) =>
      storage.tasks.listAll(context.scope, {
        limit: 100,
        ...(cursor ? { cursor } : {}),
      }),
    );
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
      const work = await storage.transaction(context, async (tx) =>
        (
          await collectPages((cursor) =>
            tx.list('conversation-work', {
              limit: 100,
              ...(cursor ? { cursor } : {}),
            }),
          )
        )
          .map(({ value }) => value)
          .filter((entry) => entry.clientMessageId === clientMessageId)
          .map(({ view, clientMessageId: id }) => ({ ...view, clientMessageId: id })),
      );
      const [gatewayTasks, tasks] = await Promise.all([
        collectPages((cursor) => chat.allTasks(cursor)),
        storedTasks(),
      ]);
      await archive('goal-outcome.json', { sealedAt, runs, work, gatewayTasks, tasks });
    },
    async diagnose() {},
  };
}
