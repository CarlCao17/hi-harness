import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { compileConversationContext } from '../../packages/context/dist/index.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import { createDebugExecution } from '../../packages/conversations/dist/debug.js';
import {
  createEventDecisionService,
  createEventService,
} from '../../packages/events/dist/index.js';
import { startGateway } from '../../packages/gateway/dist/index.js';
import { createGoalUpdateService } from '../../packages/notifications/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createGoalToolService } from '../../packages/tools/dist/index.js';
import { withGoalContext } from '../../apps/runtime-service/dist/bootstrap/goals/goal-context.js';
import {
  createConversationEventReceiver,
  liveDecisionSnapshot,
  withEventContext,
} from '../../apps/runtime-service/dist/bootstrap/events/event-routing.js';

import { archiveNotificationEvidence as archiveEvidence } from './notification-evidence.mjs';

const context = {
  scope: { tenantId: 'eval', accountId: 'public-eval', agentId: 'default' },
  principalId: 'public-eval',
  requestId: 'goal-eval',
  traceId: 'goal-eval',
};
const window = { deliveryAdvanceMs: 5_000, sealMs: 120_000 };

async function fixture(t, selectedEvent, performWork) {
  const root = await mkdtemp(join(tmpdir(), 'hh-eval-goal-'));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const requests = [];
  const work = [];
  let storage, conversations, events, gateway;
  async function close() {
    if (gateway) {
      await gateway.close();
      gateway = undefined;
    }
    if (conversations) {
      await conversations.close();
      conversations = undefined;
    }
    if (storage) {
      await storage.close();
      storage = undefined;
    }
  }
  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });

  async function open() {
    storage = await openSqliteStorage({ dataRoot: root });
    const debug = createDebugExecution(storage, 0);
    const tools = createGoalToolService(storage);
    conversations = createConversationService({
      storage,
      runtimeProfileId: 'fixture',
      authorizeDispatch: async () => {},
      pollIntervalMs: 10,
      context: withGoalContext(
        storage,
        withEventContext(() => events, { compile: compileConversationContext }),
      ),
      execution: {
        ...debug,
        async submit(ctx, request) {
          const run = await debug.submit(ctx, request);
          if (work.some(({ runId }) => runId === run.runId)) return run;
          const receipts = await performWork({ ctx, storage, root, request, run, tools });
          work.push({ runId: run.runId, request, receipts });
          return run;
        },
      },
    });
    events = createEventService({
      storage,
      receiver: createConversationEventReceiver(storage, conversations),
      snapshot: (ctx) => liveDecisionSnapshot(storage, conversations, ctx),
      decision: createEventDecisionService({
        async evaluate(payload) {
          requests.push(payload);
          // Deterministic outcomes exercise downstream delivery and writes. Scope propagation is
          // checked independently against the real payload and immutable Decision batch.
          return Object.fromEntries(
            payload.questions.map((question) => [
              question.id,
              question.target.type === 'goal_session' && question.request_id === selectedEvent
                ? 'do'
                : 'record',
            ]),
          );
        },
      }),
    });
    gateway = await startGateway(
      { host: '127.0.0.1', port: 0 },
      {
        conversations,
        async authenticate(token) {
          assert.equal(token, 'synthetic-goal-eval');
          return context;
        },
        status: { protocolVersion: 1, execution: 'debug', persistence: 'sqlite' },
        services: { tools, goalEdits: tools, updates: createGoalUpdateService({ storage }) },
      },
    );
  }

  await open();
  return {
    root,
    requests,
    work,
    get storage() {
      return storage;
    },
    get conversations() {
      return conversations;
    },
    async restart() {
      await close();
      await open();
    },
    async request(path, body) {
      const response = await fetch(gateway.url + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          authorization: 'Bearer synthetic-goal-eval',
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      return result;
    },
    async ingest(event, window, target) {
      const timestamp = new Date().toISOString();
      const receipt = await events.ingest(context, {
        request_id: event.id,
        timestamp,
        client: { os: 'web', app: 'synthetic-eval', detail: {} },
        body: { text: event.text },
      });
      await events.processPending(context);
      t.mock.timers.tick(window.deliveryAdvanceMs);
      await events.processDeliveries(context);
      if (event.id === selectedEvent) {
        for (let attempt = 0; attempt < 200; attempt++) {
          const view = await conversations.snapshot(context, target.conversationId);
          if (view.turns.some(({ state }) => state === 'succeeded' || state === 'failed')) break;
          await delay(10);
        }
      }
      t.mock.timers.tick(window.sealMs - window.deliveryAdvanceMs);
      await events.processDeliveries(context);
      const record = await events.get(context, receipt.eventId);
      const batch = record.evaluation?.batchId
        ? await events.getBatch(context, record.evaluation.batchId)
        : null;
      const id = record.delivery?.receipt?.batch_id;
      return {
        timestamp,
        sealedAt: new Date().toISOString(),
        record,
        batch,
        delivery: id ? await events.getDelivery(context, id) : null,
        conversation: await conversations.snapshot(context, target.conversationId),
      };
    },
  };
}

async function seed(f, input) {
  const main = await f.conversations.main(context);
  const goal = await f.storage.goals.create(context.scope, {
    ownerPrincipalId: context.principalId,
    homeConversationId: main.conversationId,
    ...input,
  });
  const target = await f.conversations.goal(context, { goalId: goal.goalId, title: goal.title });
  return { goal, target };
}

function assertDelivery(evidence, target) {
  const { record, delivery, conversation } = evidence;
  assert.equal(record.delivery.status, 'accepted');
  assert.equal(delivery.target.type, 'goal_session');
  assert.equal(delivery.batch.events[0].event.request_id, record.received.event.request_id);
  const [turn] = conversation.turns;
  assert.equal(conversation.turns.length, 1);
  assert.equal(turn.conversationId, target.conversationId);
  assert.equal(turn.state, 'succeeded');
  const message = conversation.messages.find(({ messageId }) => messageId === turn.messageId);
  assert.equal(message.sourceRef, 'event:' + delivery.parentBatchId);
  assert.ok(turn.runId);
  return turn;
}

test(
  'a revised goal rule survives restart, scopes Decision, and completes the original task',
  { timeout: 15000 },
  async (t) => {
    const scenario = {
      goal: {
        title: 'Release validation',
        description: 'Follow verification within the currently assigned environment.',
        kind: 'ongoing',
        rules: ['Follow sandbox and preview validation.'],
      },
      task: {
        title: 'Prepare sandbox validation notes',
        description: 'Review the sandbox evidence and keep the original task.',
        worker: 'agent',
      },
      edit: { number: 1, text: 'Follow only sandbox validation. Do not wake on preview events.' },
      events: [
        { id: 'preview', text: 'Preview verification is complete, receipt DEMO-PREVIEW-602.' },
        { id: 'sandbox', text: 'Sandbox verification is complete, receipt DEMO-SANDBOX-602.' },
      ],
    };
    let original;
    let goal;
    const f = await fixture(t, 'sandbox', async ({ ctx, root, request, run, tools }) => {
      if (!request.context.instruction.includes('DEMO-SANDBOX-602')) return [];
      await writeFile(
        join(root, 'sandbox-draft.md'),
        '# Sandbox validation notes\n\nVerification complete. Receipt DEMO-SANDBOX-602.\n',
        { flag: 'wx' },
      );
      return [
        await tools.invoke(ctx, {
          name: 'tasks_edit',
          runId: run.runId,
          callId: 'complete-original-task',
          origin: { runId: run.runId, conversationId: request.owner.conversationId },
          taskOwner: { goalId: goal.goalId },
          input: {
            taskId: original.taskId,
            expectedRevision: original.revision,
            patch: { state: 'done' },
          },
        }),
      ];
    });
    const seeded = await seed(f, scenario.goal);
    goal = seeded.goal;
    const { target } = seeded;
    ({ task: original } = await f.storage.tasks.create(context.scope, {
      owner: { goalId: goal.goalId },
      ...scenario.task,
    }));
    const edited = await f.request('/v1/goals/' + goal.goalId + '/rules', {
      expectedRevision: goal.revision,
      ...scenario.edit,
    });
    await f.restart();
    const restored = await f.storage.goals.get(context.scope, goal.goalId);
    const restoredTarget = await f.conversations.goal(context, {
      goalId: goal.goalId,
      title: goal.title,
    });
    const previewResult = await f.ingest(scenario.events[0], window, target);
    const sandboxResult = await f.ingest(scenario.events[1], window, target);
    const tasks = await f.storage.tasks.listAll(context.scope, { limit: 100 });
    const draft = await readFile(join(f.root, 'sandbox-draft.md'), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });

    assert.equal(restoredTarget.conversationId, target.conversationId);
    assert.equal(restored.revision, goal.revision + 1);
    assert.deepEqual(restored.rules, [scenario.edit.text]);
    assert.equal(
      previewResult.record.evaluation?.status,
      'decided',
      'Unknown: Preview Decision did not complete',
    );
    assert.equal(
      sandboxResult.record.evaluation?.status,
      'decided',
      'Unknown: Sandbox Decision did not complete',
    );
    assert.equal(
      previewResult.record.evaluation.decisions.find(
        ({ target }) => target.id === goal.goalSessionId,
      ).tag,
      'record',
    );
    assert.equal(previewResult.delivery, null);
    assert.equal(previewResult.conversation.turns.length, 0);
    const turn = assertDelivery(sandboxResult, target);
    assert.equal(f.work.length, 1);
    assert.equal(f.work[0].runId, turn.runId);
    assert.equal(f.work[0].receipts[0].isError, false);
    assert.match(draft, /DEMO-SANDBOX-602/);
    assert.equal(tasks.nextCursor, undefined);
    assert.equal(tasks.items.length, 1);
    assert.equal(tasks.items[0].taskId, original.taskId);
    assert.equal(tasks.items[0].revision, original.revision + 1);
    assert.equal(tasks.items[0].state, 'done');
    assert.equal(f.requests.length, 2);
    const observations = [previewResult, sandboxResult].map(({ batch, record }) => {
      const requestId = record.received.event.request_id;
      const candidate = batch?.input.routing_rules.find(
        ({ target }) => target.id === goal.goalSessionId,
      );
      const request = f.requests.find(({ questions }) =>
        questions.some(({ request_id }) => request_id === requestId),
      );
      const question = request?.questions.find(
        ({ request_id, target }) => request_id === requestId && target.id === goal.goalSessionId,
      );
      return {
        requestId,
        batchId: record.evaluation.batchId,
        batchInputId: batch?.input.batch_id,
        batchRequestIds: batch?.input.events.map(({ event }) => event.request_id),
        candidate,
        requestState: request?.state,
        question,
      };
    });
    await archiveEvidence('PUBLIC-GOAL-SCOPE-01', {
      goalId: goal.goalId,
      goalSessionId: goal.goalSessionId,
      restored,
      original,
      tasks,
      rules: { current: scenario.edit.text, previous: scenario.goal.rules[0] },
      requestIds: scenario.events.map(({ id }) => id),
      observations,
    });
    for (const row of observations) {
      assert.equal(row.batchId, row.batchInputId);
      assert.ok(row.batchRequestIds.includes(row.requestId));
      assert.ok(row.question?.id, 'Goal is missing from the actual questions');
      assert.equal(typeof row.requestState, 'string');
      assert.ok(JSON.stringify(row.candidate)?.includes(scenario.edit.text));
      const decisionInput = row.requestState + row.question.instructions;
      assert.ok(decisionInput.includes(scenario.edit.text), 'Decision omitted the persisted rule');
      assert.ok(!decisionInput.includes(scenario.goal.rules[0]), 'Decision retained the old rule');
    }
  },
);

const progressScenario = {
  goal: {
    title: 'Payment review assignment',
    description: 'Track the payment review handoff and publish confirmed ownership.',
    kind: 'ongoing',
  },
  variants: [
    { id: 'assigned', text: 'Alex owns the payment review. Confirmed in DEMO-SPLIT-611.' },
    { id: 'pending', text: 'Payment review is still under discussion. No owner is confirmed.' },
  ],
};
for (const event of progressScenario.variants) {
  test(
    'public goal updates reflect the ' + event.id + ' ownership case',
    { timeout: 10000 },
    async (t) => {
      const evidenceRef = 'https://example.invalid/eval/DEMO-SPLIT-611';
      const summary = 'Payment review owner confirmed';
      const content = '- Alex owns the payment review.';
      let goal;
      const f = await fixture(t, 'assigned', async ({ ctx, request, run, tools }) => [
        await tools.invoke(ctx, {
          name: 'goals_publish_progress',
          runId: run.runId,
          callId: 'publish-assignment',
          origin: { runId: run.runId, conversationId: request.owner.conversationId },
          input: { goalId: goal.goalId, summary, content, evidenceRefs: [evidenceRef] },
        }),
      ]);
      const seeded = await seed(f, progressScenario.goal);
      goal = seeded.goal;
      const { target } = seeded;
      const before = await f.request('/v1/goal-updates');
      const delivered = await f.ingest(event, window, target);
      const stored = await f.storage.goalProgress.list(
        context.scope,
        { type: 'goal', id: goal.goalId },
        { limit: 100 },
      );
      const updates = await f.request('/v1/goal-updates');

      await archiveEvidence('PUBLIC-GOAL-PROGRESS-01-' + event.id, {
        requestId: delivered.record.received.event.request_id,
        decisionStatus: delivered.record.evaluation?.status,
        before,
        delivery: delivered.delivery,
        turns: delivered.conversation.turns,
        stored,
        updates,
      });
      assert.equal(before.items.length, 0);
      assert.equal(updates.nextCursor, undefined);
      assert.equal(stored.nextCursor, undefined);
      assert.equal(
        delivered.record.evaluation?.status,
        'decided',
        'Unknown: assignment Decision did not complete',
      );
      if (event.id === 'pending') {
        assert.equal(delivered.delivery, null);
        assert.deepEqual(delivered.conversation.turns, []);
        assert.deepEqual(stored.items, []);
        assert.deepEqual(updates.items, []);
        return;
      }
      const turn = assertDelivery(delivered, target);
      assert.equal(f.work[0].runId, turn.runId);
      assert.equal(f.work[0].receipts[0].isError, false);
      assert.equal(stored.items.length, 1);
      assert.equal(updates.items.length, 1);
      const [saved] = stored.items;
      const [visible] = updates.items;
      assert.equal(visible.updateId, saved.progressId);
      assert.equal(visible.goalId, goal.goalId);
      assert.equal(visible.runId, turn.runId);
      assert.equal(saved.runId, turn.runId);
      assert.equal(visible.content, content);
      assert.equal(saved.content, content);
      assert.equal(visible.title, summary);
      assert.deepEqual(visible.evidenceRefs, [evidenceRef]);
      assert.deepEqual(saved.evidenceRefs, [evidenceRef]);
    },
  );
}
