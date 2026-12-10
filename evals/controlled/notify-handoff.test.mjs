import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createUnifiedOutput } from '../../apps/runtime-service/dist/bootstrap/conversations/unified-output.js';
import { createTaskNudge } from '../../apps/runtime-service/dist/bootstrap/goals/task-nudge.js';
import { debugContext } from '../../packages/conversations/dist/debug.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import { createSchedulerService } from '../../packages/scheduler/dist/index.js';
import { createOutputToolService } from '../../packages/tools/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { archiveNotificationEvidence } from './notification-evidence.mjs';

const context = {
  scope: { tenantId: 'eval', accountId: 'owner', agentId: 'pa' },
  principalId: 'owner',
  requestId: 'notification-handoff',
  traceId: 'notification-handoff',
};
const iso = (time) => new Date(time).toISOString();

async function runBranch(t, action) {
  const root = await mkdtemp(join(tmpdir(), 'hh-public-notify-handoff-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const conversations = createConversationService({
    storage,
    context: debugContext,
    runtimeProfileId: 'fixture',
    authorizeDispatch: async () => {},
  });
  let time = Date.now();
  const checkAt = time + 60_000;
  const reviewAt = time + 120_000;
  const dueAt = time + 180_000;
  const scheduler = createSchedulerService({
    storage,
    ingest: async () => assert.fail('A Task check must not enter Event processing'),
    now: () => time,
  });
  const wakes = [];
  const nudge = createTaskNudge({
    storage,
    conversations: {
      goal: (...args) => conversations.goal(...args),
      get: (...args) => conversations.get(...args),
      async deliver(ctx, request) {
        const receipt = await conversations.deliver(ctx, request);
        wakes.push({ at: time, sourceRef: request.sourceRef, request, receipt });
        return receipt;
      },
    },
    scheduler,
    enabled: () => true,
    now: () => time,
  });
  const reviews = [];
  const output = createUnifiedOutput({
    storage,
    conversations,
    runtimes: {
      nativeInferenceModels: async () => [],
      async complete(_context, _profile, { prompt }) {
        reviews.push({ at: Date.now(), prompt });
        return JSON.stringify({ decision: 'now', reason: 'controlled-release-review' });
      },
    },
    scheduler: () => scheduler,
  });
  t.after(async () => {
    await output.close();
    await nudge.close();
    await scheduler.close();
    await conversations.close();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const main = await conversations.main(context);
  const goal = await storage.goals.create(context.scope, {
    ownerPrincipalId: context.principalId,
    homeConversationId: main.conversationId,
    title: 'Release R-51',
    description: 'Verify release materials.',
    kind: 'ongoing',
    rules: [],
  });
  const goalChat = await conversations.goal(context, { goalId: goal.goalId, title: goal.title });
  const original = (
    await storage.tasks.create(context.scope, {
      owner: { goalId: goal.goalId },
      worker: 'agent',
      title: 'Review R-51 materials',
      description: 'Review version V6.',
      checkAt: iso(checkAt),
    })
  ).task;
  await nudge.resume(context);
  await scheduler.resume(context);
  assert.equal(Date.parse(original.checkAt), checkAt);
  const advance = async (target) => {
    time = target;
    await scheduler.processDue(context);
    await scheduler.processDue(context);
  };
  await advance(checkAt - 1);
  assert.deepEqual(wakes, []);

  if (action === 'retain-check') {
    await advance(reviewAt);
    assert.equal(wakes.length, 1, 'The uncancelled check must wake its original Goal');
    assert.equal(wakes[0].request.conversationId, goalChat.conversationId);
    assert.equal(wakes[0].request.trigger.sourceId, 'task-nudge');
    assert.ok(wakes[0].request.text.includes(original.taskId));
    await archiveNotificationEvidence('PUBLIC-NTF-01-retain-check', {
      status: 'pass',
      original,
      wakes,
      reviewedThrough: iso(time),
    });
    return;
  }

  const notice = 'R-51 V7 is missing the rollback verification page.';
  const message = action === 'notify' ? notice : 'R-51 V7 includes all required pages.';
  const handoff = await conversations.appendExternalMessage(context, {
    conversationId: main.conversationId,
    messageKey: 'release-handoff-v7',
    sourceRef: 'goal:synthetic-release-handoff',
    text: message,
  });
  const edit = await storage.tasks.update(context.scope, {
    taskId: original.taskId,
    expectedRevision: original.revision,
    patch: { description: message, checkAt: null, dueAt: iso(dueAt) },
  });
  assert.equal(edit.status, 'updated');
  await nudge.changed(context, original.taskId);
  await conversations.selectProfile(context, main.conversationId, 'fixture');
  await output.settings(context, { quietEnabled: false, cooldownMinutes: 0 });
  const receiverFile = join(root, 'receiver.jsonl');
  await writeFile(receiverFile, '');
  let finalOutput;
  if (action === 'notify') {
    const tools = createOutputToolService(output);
    const result = await tools.invoke(context, {
      name: 'request_output',
      runId: 'release-v7-control',
      callId: 'release-reminder',
      origin: {
        conversationId: main.conversationId,
        runId: 'release-v7-control',
        trigger: {
          kind: 'event',
          sourceId: handoff.messageId,
          summary: 'Synthetic release handoff',
        },
      },
      input: {
        reason: 'task_followup',
        itemRef: { type: 'task', id: original.taskId },
        content: { type: 'text', text: notice },
      },
    });
    assert.equal(result.isError, false, JSON.stringify(result));
    const { requestId } = result.output;
    for (let i = 0; i < 200 && !output.isIdle(); i++) await delay(5);
    assert.equal(output.isIdle(), true);
    const claim = await output.claim(context, requestId, 'desktop_notification');
    assert.ok(claim.deliveryId, 'The local receiver must claim the reminder');
    await appendFile(receiverFile, JSON.stringify({ at: Date.now(), ...claim }) + '\n');
    await output.receipt(context, requestId, claim.deliveryId, 'accepted');
    assert.deepEqual(await output.claim(context, requestId, 'desktop_notification'), {});
    finalOutput = await output.get(context, requestId);
  }
  await advance(checkAt);
  await advance(reviewAt);
  const history = await conversations.history(context, main.conversationId, { limit: 100 });
  assert.equal(history.nextCursor, undefined);
  const visible = history.items.filter(({ sourceRef }) => sourceRef?.startsWith('speak:'));
  const receiver = (await readFile(receiverFile, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map(JSON.parse);
  const current = await storage.tasks.get(context.scope, original.taskId);
  const tasks = await storage.tasks.listAll(context.scope, { limit: 10 });
  const outputs = await storage.transaction(context, (tx) =>
    tx.list('output-requests', { limit: 10 }),
  );
  assert.deepEqual(
    tasks.items.map(({ taskId }) => taskId),
    [original.taskId],
  );
  assert.equal(tasks.nextCursor, undefined);
  assert.equal(outputs.nextCursor, undefined);
  assert.equal(current.state, 'open');
  assert.equal(current.description, message);
  assert.equal(current.revision, original.revision + 1);
  assert.equal(current.checkAt, null);
  assert.equal(Date.parse(current.dueAt), dueAt);
  assert.deepEqual(wakes, []);
  assert.equal(output.isIdle(), true);
  if (action === 'notify') {
    assert.equal(reviews.length, 1);
    assert.equal(outputs.items.length, 1);
    assert.equal(finalOutput.status, 'written');
    assert.equal(finalOutput.candidate.itemRef.id, original.taskId);
    assert.equal(finalOutput.candidate.content.text, notice);
    assert.equal(finalOutput.decision, 'now');
    assert.equal(visible.length, 1);
    assert.equal(visible[0].text, notice);
    assert.ok(Date.parse(visible[0].createdAt) <= reviewAt);
    assert.equal(
      finalOutput.deliveries.find(({ channelId }) => channelId === 'conversation')?.messageId,
      visible[0].messageId,
    );
    assert.equal(receiver.length, 1);
    assert.equal(receiver[0].preview, notice);
    assert.ok(receiver[0].at <= reviewAt);
    assert.ok(
      finalOutput.deliveries.some(
        ({ deliveryId, state }) => deliveryId === receiver[0].deliveryId && state === 'accepted',
      ),
    );
  } else {
    assert.deepEqual(visible, []);
    assert.deepEqual(receiver, []);
    assert.deepEqual(reviews, []);
    assert.deepEqual(outputs.items, []);
  }
  await archiveNotificationEvidence('PUBLIC-NTF-01-' + action, {
    status: 'pass',
    original,
    handoff,
    current,
    reviews,
    wakes,
    visible,
    output: finalOutput,
    receiver,
    window: { checkAt: iso(checkAt), reviewAt: iso(reviewAt), observedThrough: iso(time) },
  });
}

test('release handoff retains the Task and cancels its old check with one reminder or silence', async (t) => {
  for (const action of ['retain-check', 'notify', 'silent']) await runBranch(t, action);
});
