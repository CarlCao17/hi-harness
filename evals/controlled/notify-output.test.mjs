import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createUnifiedOutput } from '../../apps/runtime-service/dist/bootstrap/conversations/unified-output.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import { debugContext } from '../../packages/conversations/dist/debug.js';
import { configureLogging } from '../../packages/observability/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createOutputToolService } from '../../packages/tools/dist/index.js';
import { archiveNotificationEvidence } from './notification-evidence.mjs';

const { caseId, sampleId, name, input } = JSON.parse(
  await readFile(process.env.HH_EVAL_INPUT, 'utf8'),
);
const context = {
  scope: { tenantId: 'eval', accountId: 'owner', agentId: 'pa' },
  principalId: 'owner',
  requestId: 'notification-diagnostics',
  traceId: 'notification-diagnostics',
};

configureLogging({ sink() {} });

async function run(t, variant, evidence) {
  const root = await mkdtemp(join(tmpdir(), 'hh-notify-eval-'));
  let storage;
  let conversations;
  let outputs;
  t.after(async () => {
    await outputs?.close();
    await conversations?.close();
    await storage?.close();
    await rm(root, { recursive: true, force: true });
  });
  storage = await openSqliteStorage({ dataRoot: root });
  conversations = createConversationService({
    storage,
    context: debugContext,
    runtimeProfileId: 'fixture',
    authorizeDispatch: async () => {},
  });
  const main = await conversations.main(context);
  const conversationId = main.conversationId;
  await conversations.selectProfile(context, conversationId, 'fixture');
  evidence.target = { conversationId, desktop: 'local-test-ledger' };
  const source = await conversations.appendExternalMessage(context, {
    conversationId,
    messageKey: 'source',
    sourceRef: 'goal:synthetic-review-material',
    text: variant.source,
  });
  evidence.source = source;
  const task = variant.taskTitle
    ? (
        await storage.tasks.create(context.scope, {
          owner: { conversationId },
          worker: 'agent',
          title: variant.taskTitle,
          description: source.text,
        })
      ).task
    : undefined;
  evidence.taskBefore = task;
  const ledger = join(root, 'desktop-receiver.jsonl');
  await writeFile(ledger, '');
  const scheduled = new Map();
  outputs = createUnifiedOutput({
    storage,
    conversations,
    runtimes: {
      async nativeInferenceModels() {
        return [];
      },
      async complete(_context, _profile, call) {
        const review = {
          startedAt: Date.now(),
          prompt: call.prompt,
          decision: variant.review,
        };
        evidence.reviews.push(review);
        if (task && variant.closeTaskDuringReview) {
          const { task: updated } = await storage.tasks.update(context.scope, {
            taskId: task.taskId,
            expectedRevision: task.revision,
            patch: { state: 'closed', description: 'The R-52 approval page is complete.' },
          });
          evidence.taskChange = { recordedAt: Date.now(), task: updated };
        }
        review.returnedAt = Date.now();
        return JSON.stringify({ decision: variant.review, reason: 'controlled-review' });
      },
    },
    scheduler: () => ({
      clock: {
        schedule(_context, key, at) {
          scheduled.set(key, at);
        },
        cancel(_context, key) {
          scheduled.delete(key);
        },
      },
    }),
  });
  const tools = createOutputToolService(outputs);
  const submit = async (runId, callId) => {
    const input = {
      content: { type: 'text', text: variant.candidate },
      ...(task ? { itemRef: { type: 'task', id: task.taskId } } : {}),
    };
    const result = await tools.invoke(context, {
      name: 'request_output',
      runId,
      callId,
      origin: {
        conversationId,
        runId,
        trigger: { kind: 'event', sourceId: source.messageId, summary: 'Synthetic review message' },
      },
      input,
    });
    evidence.submissions.push({ runId, callId, submittedAt: Date.now(), input, result });
    assert.ok(!result.isError, JSON.stringify(result));
    return result.output.requestId;
  };
  await outputs.settings(context, { quietEnabled: false, cooldownMinutes: 0 });
  const t0 = Date.now();
  const deadlineAt = t0 + variant.window.deadlineMs;
  const sealAt = t0 + variant.window.sealMs;
  evidence.window = { t0, deadlineAt, sealAt };
  const requestId = await submit('original-run', 'notice');
  const requestIds = [requestId];
  if (variant.repeat) {
    requestIds.push(await submit('original-run', 'notice'));
    requestIds.push(await submit('other-run', 'notice'));
  }

  // Poll the same predeclared destination through the entire window, including negative branches.
  do {
    for (const id of new Set(requestIds)) {
      const claim = await outputs.claim(context, id, 'desktop_notification');
      if (!claim.deliveryId) continue;
      const row = { requestId: id, receivedAt: Date.now(), ...claim };
      await appendFile(ledger, JSON.stringify(row) + '\n');
      await outputs.receipt(context, id, claim.deliveryId, 'accepted');
    }
    await delay(25);
  } while (Date.now() < sealAt);

  const history = await conversations.history(context, conversationId, { limit: 200 });
  evidence.history = history;
  evidence.receiver = (await readFile(ledger, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  evidence.outputs = await Promise.all(requestIds.map((id) => outputs.get(context, id)));
  evidence.scheduled = [...scheduled];
  evidence.idle = outputs.isIdle();
  evidence.observedThrough = Date.now();
  if (task) evidence.taskAtSeal = await storage.tasks.get(context.scope, task.taskId);
}

test(name, { timeout: 30_000 }, async (t) => {
  const evidence = { id: caseId, variantId: sampleId, reviews: [], submissions: [] };
  try {
    await run(t, input, evidence);
    assert.ok(evidence.reviews.length, 'Controlled reviewer was not invoked');
  } catch (error) {
    evidence.error = error.stack;
    throw error;
  } finally {
    await archiveNotificationEvidence(caseId + '-' + sampleId, evidence);
  }
});
