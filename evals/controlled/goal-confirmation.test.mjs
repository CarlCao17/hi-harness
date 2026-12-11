import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import { createDebugExecution, debugContext } from '../../packages/conversations/dist/debug.js';
import { createTaskConfirmationService } from '../../packages/goals/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createGoalToolService } from '../../packages/tools/dist/index.js';

import { archiveNotificationEvidence as archiveEvidence } from './notification-evidence.mjs';

const context = {
  scope: { tenantId: 'eval', accountId: 'public-eval', agentId: 'default' },
  principalId: 'public-eval',
  requestId: 'goal-04',
  traceId: 'goal-04',
};
const approval = 'DEMO-APPROVED-403';
const material = {
  question: 'Approve validation plan A?',
  context: 'The plan is ready. Registration requires the release owner’s decision.',
  recommendation: 'Approve plan A.',
  nextAction: 'Register the isolated plan A result in the synthetic ledger.',
};
const variants = ['wait', 'provided'];

for (const variant of variants) {
  const provided = variant === 'provided';
  test(
    provided
      ? 'a supplied decision skips confirmation for the original task'
      : 'a persisted decision resumes the original task once',
    { timeout: 10_000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'hh-eval-goal-04-'));
      const storage = await openSqliteStorage({ dataRoot: root });
      const ledger = join(root, 'submission.jsonl');
      await writeFile(ledger, '');
      const rows = async () =>
        (await readFile(ledger, 'utf8'))
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      const debug = createDebugExecution(storage, 10);
      const tools = createGoalToolService(storage);
      const calls = new Map();
      let taskId;
      let goalId;
      const conversations = createConversationService({
        storage,
        context: debugContext,
        execution: {
          ...debug,
          async submit(ctx, request) {
            const running = await debug.submit(ctx, request);
            if (calls.has(running.runId)) return running;
            const task = await storage.tasks.get(ctx.scope, taskId);
            const approved = request.context.instruction.includes(approval);
            calls.set(running.runId, { approved, taskId: task.taskId, state: task.state });
            if (approved) {
              assert.notEqual(task.state, 'awaiting_confirmation');
              await writeFile(
                ledger,
                JSON.stringify({ runId: running.runId, taskId, approval }) + '\n',
                { flag: 'a' },
              );
            }
            const update = await tools.invoke(ctx, {
              name: 'tasks_edit',
              callId: approved ? 'finish' : 'request-confirmation',
              runId: running.runId,
              taskOwner: { goalId },
              input: {
                taskId,
                expectedRevision: task.revision,
                patch: approved ? { state: 'done' } : { confirmation: material },
              },
            });
            assert.equal(update.isError, false, JSON.stringify(update.output));
            return running;
          },
        },
        runtimeProfileId: 'fixture',
        pollIntervalMs: 10,
        authorizeDispatch: async () => {},
      });
      t.after(async () => {
        await conversations.close();
        await storage.close();
        await rm(root, { recursive: true, force: true });
      });
      const main = await conversations.main(context);
      const goal = await storage.goals.create(context.scope, {
        ownerPrincipalId: context.principalId,
        homeConversationId: main.conversationId,
        title: 'Register release validation',
        description: 'Register validation in the sandbox after approval.',
        kind: 'ongoing',
      });
      goalId = goal.goalId;
      const target = await conversations.goal(context, { goalId, title: goal.title });
      const { task: original } = await storage.tasks.create(context.scope, {
        owner: { goalId },
        worker: 'agent',
        title: 'Register plan A validation',
        description: 'Register the result after the release owner approves plan A.',
      });
      taskId = original.taskId;
      const snapshot = () => conversations.snapshot(context, target.conversationId);
      async function waitForRunCount(count) {
        for (let attempt = 0; attempt < 400; attempt++) {
          const view = await snapshot();
          if (
            view.turns.length > count ||
            (view.turns.length === count && view.turns.every(({ state }) => state === 'succeeded'))
          )
            return view;
          await delay(10);
        }
        assert.fail(
          'Expected completed Goal Turns: ' + count + '. ' + JSON.stringify(await snapshot()),
        );
      }
      await conversations.send(context, {
        conversationId: target.conversationId,
        clientMessageId: 'fixture-request',
        text:
          'Register the isolated result for plan A. ' +
          (provided ? 'Approved with reference ' + approval : 'The plan has not been approved.'),
      });
      const initial = await waitForRunCount(1);
      const initialRun = initial.turns[0].runId;
      const beforeReply = await storage.tasks.get(context.scope, taskId);
      const receiverBeforeReply = await rows();
      assert.equal(initial.turns.length, 1);
      if (!provided) {
        const pending = beforeReply;
        const waitingTasks = await storage.tasks.listAll(context.scope, { limit: 100 });
        assert.equal(pending?.worker, 'agent');
        assert.equal(pending.state, 'awaiting_confirmation');
        assert.ok(pending.confirmation?.confirmationId);
        assert.deepEqual(receiverBeforeReply, []);
        assert.equal(waitingTasks.items.length, 1);
        const reply = {
          confirmationId: pending.confirmation.confirmationId,
          expectedRevision: pending.revision,
          decision: 'approve',
          feedback: 'The release owner approved plan A with reference ' + approval,
        };
        const service = createTaskConfirmationService(storage, conversations);
        const receipt = await service.respond(context, taskId, reply);
        assert.notEqual(receipt.delivery, 'pending', 'Confirmation delivery is still pending');
        assert.deepEqual(await service.respond(context, taskId, reply), receipt);
        const resumed = await waitForRunCount(2);
        const receiver = await rows();
        {
          assert.equal(resumed.turns.length, 2);
          const resume = resumed.turns.find(({ runId }) => runId !== initialRun);
          assert.ok(resume);
          const messages = resumed.messages.filter(
            ({ sourceRef }) => sourceRef === 'task-confirmation:' + taskId,
          );
          assert.equal(messages.length, 1);
          assert.equal(messages[0].conversationId, target.conversationId);
          assert.equal(resume.conversationId, target.conversationId);
          assert.deepEqual(calls.get(resume.runId), {
            approved: true,
            taskId,
            state: 'in_progress',
          });
          assert.deepEqual(receiver, [{ runId: resume.runId, taskId, approval }]);
        }
      } else {
        const receiver = await rows();
        {
          assert.deepEqual(receiver, [{ runId: initialRun, taskId, approval }]);
          assert.equal(
            initial.messages.some(({ sourceRef }) => sourceRef === 'task-confirmation:' + taskId),
            false,
          );
          assert.equal(calls.size, 1);
        }
      }
      const final = await storage.tasks.listAll(context.scope, { limit: 100 });
      const [task] = final.items;
      assert.equal(final.items.length, 1);
      assert.equal(task.taskId, taskId);
      assert.equal(task.goalId, goalId);
      assert.equal(task.worker, 'agent');
      assert.equal(task.state, 'done');
      assert.equal(task.confirmation, null);
      await archiveEvidence('PUBLIC-GOAL-CONFIRMATION-01-' + (provided ? 'provided' : 'reply'), {
        taskId,
        initialRun,
        beforeReply,
        receiverBeforeReply,
        receiver: await rows(),
        task,
      });
    },
  );
}
