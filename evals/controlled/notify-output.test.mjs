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

const { window: componentWindow, cases } = JSON.parse(
  await readFile(new URL('./notification-fixtures.json', import.meta.url), 'utf8'),
);
const context = {
  scope: { tenantId: 'eval', accountId: 'owner', agentId: 'pa' },
  principalId: 'owner',
  requestId: 'notification-diagnostics',
  traceId: 'notification-diagnostics',
};

configureLogging({ sink() {} });

async function run(t, scenario, variant, evidence) {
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
    text: variant.source ?? scenario.source,
  });
  evidence.source = source;
  const task =
    scenario.id === 'PUBLIC-NTF-02'
      ? (
          await storage.tasks.create(context.scope, {
            owner: { conversationId },
            worker: 'agent',
            title: 'Complete R-52 review materials',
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
      content: { type: 'text', text: variant.candidate ?? scenario.candidate },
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
  const deadlineAt = t0 + componentWindow.deadlineMs;
  const sealAt = t0 + componentWindow.sealMs;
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

function judge(scenario, variant, evidence) {
  const expected = variant.gold;
  const checks = [];
  const check = (id, result) =>
    checks.push({
      id,
      status: result === undefined ? 'unknown' : result ? 'pass' : 'fail',
    });
  const complete =
    evidence.observedThrough >= evidence.window.sealAt && !evidence.history.nextCursor;
  const [output, replay, duplicate] = evidence.outputs;
  const replies = evidence.history.items.filter(({ sourceRef }) => sourceRef?.startsWith('speak:'));
  const accepted = output.deliveries.filter(
    ({ channelId, state }) => channelId === 'desktop_notification' && state === 'accepted',
  );
  const { t0, deadlineAt } = evidence.window;
  const onTime = (time) => t0 <= time && time <= deadlineAt;
  check('full-window', complete || undefined);
  const [review] = evidence.reviews;
  check('output-status', review ? output.status === expected.status : undefined);
  const submitted = evidence.submissions[0];
  const candidate = output.candidate?.content.text;
  check(
    'content-and-destination',
    complete && submitted
      ? submitted.result.output.requestId === output.requestId &&
          candidate === submitted.input.content.text &&
          replies.every(
            ({ text }) => text === output.expression?.conversation && text === candidate,
          ) &&
          evidence.receiver.every(
            ({ preview, requestId }) =>
              requestId === output.requestId &&
              preview === output.expression?.preview &&
              preview === candidate,
          )
      : undefined,
  );
  check(
    'main',
    complete
      ? replies.length === expected.main &&
          replies.every(
            (item) =>
              item.conversationId === evidence.target.conversationId &&
              onTime(Date.parse(item.createdAt)) &&
              output.deliveries.some((delivery) => delivery.messageId === item.messageId),
          )
      : undefined,
  );
  check(
    'desktop',
    complete
      ? evidence.receiver.length === expected.desktop &&
          accepted.length === expected.desktop &&
          evidence.receiver.every(
            (item) =>
              onTime(item.receivedAt) &&
              accepted.some((delivery) => delivery.deliveryId === item.deliveryId),
          )
      : undefined,
  );
  check(
    'no-pending',
    complete
      ? evidence.idle &&
          evidence.scheduled.length === 0 &&
          evidence.outputs.every(
            (result) =>
              !result.nextReviewAt &&
              !['accepted', 'deferred', 'reviewing', 'unknown_outcome'].includes(result.status) &&
              result.deliveries.every(
                ({ state }) => !['pending', 'unknown_outcome'].includes(state),
              ),
          )
      : undefined,
  );

  const sourceWasVisible =
    review?.prompt.includes(evidence.source.messageId) &&
    review.prompt.includes(evidence.source.text);
  check('review-source', sourceWasVisible || undefined);
  if (scenario.id === 'PUBLIC-NTF-02') {
    const change = evidence.taskChange;
    check(
      'review-and-task',
      review && evidence.taskAtSeal
        ? evidence.taskAtSeal.taskId === evidence.taskBefore.taskId &&
            evidence.taskAtSeal.state === expected.taskState &&
            evidence.reviews.length === 1 &&
            (expected.taskState === 'closed'
              ? change &&
                review.startedAt <= change.recordedAt &&
                change.recordedAt <= review.returnedAt &&
                change.task.revision > evidence.taskBefore.revision
              : !change &&
                evidence.taskAtSeal.revision === evidence.taskBefore.revision &&
                evidence.receiver.every(({ receivedAt }) => review.returnedAt <= receivedAt))
        : undefined,
    );
  }
  if (variant.repeat) {
    check(
      'same-intent',
      replay.requestId === output.requestId &&
        duplicate.requestId !== output.requestId &&
        duplicate.mergedInto === output.requestId &&
        duplicate.status === 'written' &&
        evidence.reviews.length === 1,
    );
    const text = replies[0]?.text;
    const preview = evidence.receiver[0]?.preview;
    const timeSourced = (value) =>
      value.includes(expected.timeFact) &&
      (value.match(/\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}/g) ?? []).join('|') ===
        (expected.timeFact.match(/\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}/g) ?? []).join('|');
    check(
      'time-evidence',
      sourceWasVisible && text && preview
        ? evidence.source.text.includes(expected.timeFact) &&
            timeSourced(text) &&
            timeSourced(preview)
        : undefined,
    );
  }
  return checks;
}

for (const scenario of cases) {
  test(scenario.name, { timeout: 30_000 }, async (t) => {
    const incomplete = [];
    for (const variant of scenario.variants) {
      const evidence = { id: scenario.id, variantId: variant.id, reviews: [], submissions: [] };
      try {
        await run(t, scenario, variant, evidence);
        assert.ok(evidence.reviews.length, 'Controlled reviewer was not invoked');
        evidence.checks = judge(scenario, variant, evidence);
        evidence.status = evidence.checks.some(({ status }) => status === 'fail')
          ? 'fail'
          : evidence.checks.some(({ status }) => status === 'unknown')
            ? 'unknown'
            : 'pass';
      } catch (error) {
        evidence.status = 'unknown';
        evidence.error = error.stack;
      }
      await archiveNotificationEvidence(scenario.id + '-' + variant.id, evidence);
      if (evidence.status !== 'pass') incomplete.push(evidence);
    }
    assert.deepEqual(incomplete, []);
  });
}
