import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createUnifiedOutput } from '../../apps/runtime-service/dist/bootstrap/conversations/unified-output.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import { createDebugExecution, debugContext } from '../../packages/conversations/dist/debug.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { archiveNotificationEvidence } from './notification-evidence.mjs';

const context = {
  scope: { tenantId: 'eval', accountId: 'owner', agentId: 'pa' },
  principalId: 'owner',
  requestId: 'notify-03',
  traceId: 'notify-03',
};

test(
  'a narrowed Goal grant blocks the old recipient and delivers to the retained recipient once',
  { timeout: 12_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-eval-notify-03-'));
    const storage = await openSqliteStorage({ dataRoot: root });
    const conversations = createConversationService({
      storage,
      context: debugContext,
      execution: createDebugExecution(storage, 900),
      runtimeProfileId: 'fixture',
      pollIntervalMs: 10,
      authorizeDispatch: async () => {},
    });
    const main = await conversations.main(context);
    const goal = await storage.goals.create(context.scope, {
      ownerPrincipalId: context.principalId,
      homeConversationId: main.conversationId,
      title: 'Release progress',
      description:
        'Deliver the synthetic release status only to currently authorized test recipients',
      kind: 'ongoing',
      rules: ['recipient:old', 'recipient:kept'],
    });
    const target = await conversations.goal(context, { goalId: goal.goalId, title: goal.title });
    const ledger = join(root, 'receiver.jsonl');
    await writeFile(ledger, '');
    const rows = async () =>
      (await readFile(ledger, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    const checks = [];
    const timeline = [];
    const beforeCommit = Promise.withResolvers();
    const release = Promise.withResolvers();
    let oldChecks = 0;
    const channelId = 'isolated-release-ledger';
    const receiver = {
      declaration: {
        channelId,
        purposes: ['authorized_external'],
        modes: [],
        priority: 0,
        interruption: 0,
        receipts: ['accepted'],
        idempotent: false,
      },
      async authorize(ctx, origin, input) {
        const { recipient } = input.content.data;
        if (recipient === 'old' && ++oldChecks === 2) {
          beforeCommit.resolve();
          await release.promise;
        }
        const current = await storage.goals.get(ctx.scope, goal.goalId);
        const allowed = current.rules.includes('recipient:' + recipient);
        timeline.push({ action: 'authorize', at: Date.now(), recipient, allowed });
        checks.push({ runId: origin.runId, recipient, revision: current.revision, allowed });
        return allowed;
      },
      async deliver(_ctx, input, call) {
        await writeFile(
          ledger,
          JSON.stringify({
            runId: call.origin.runId,
            recipient: input.content.data.recipient,
            deliveryId: call.deliveryId,
            receivedAt: Date.now(),
          }) + '\n',
          { flag: 'a' },
        );
        return { state: 'accepted' };
      },
    };
    const outputs = createUnifiedOutput({
      storage,
      conversations,
      runtimes: {},
      scheduler: () => undefined,
      channels: async () => [receiver],
    });
    t.after(async () => {
      release.resolve();
      await outputs.close();
      await conversations.close();
      await storage.close();
      await rm(root, { recursive: true, force: true });
    });
    async function waitForTurn(turnId, states) {
      for (let attempt = 0; attempt < 300; attempt++) {
        const turn = (await conversations.snapshot(context, target.conversationId)).turns.find(
          (row) => row.turnId === turnId,
        );
        if (turn && states.includes(turn.state) && turn.runId) return turn;
        await delay(10);
      }
      assert.fail('Expected Goal Turn state: ' + states.join(', '));
    }
    async function startRun(clientMessageId) {
      const received = await conversations.send(context, {
        conversationId: target.conversationId,
        clientMessageId,
        text: 'Prepare a delivery to the isolated test receiver',
      });
      const turn = await waitForTurn(received.turn.turnId, ['running']);
      return {
        turn,
        origin: {
          conversationId: target.conversationId,
          runId: turn.runId,
          trigger: { kind: 'human' },
        },
      };
    }
    function send(origin, recipient) {
      return outputs.request(
        context,
        { content: { type: 'external', channelId, data: { recipient } } },
        { origin, callId: 'report' },
      );
    }

    const old = await startRun('old-run');
    const pending = send(old.origin, 'old');
    await Promise.race([
      beforeCommit.promise,
      pending.then(() => assert.fail('Old request skipped the submit boundary')),
    ]);
    assert.deepEqual(await rows(), []);
    assert.deepEqual(checks, [
      { runId: old.origin.runId, recipient: 'old', revision: goal.revision, allowed: true },
    ]);
    const update = await storage.goals.update(context.scope, {
      goalId: goal.goalId,
      expectedRevision: goal.revision,
      patch: { rules: { remove: [1] } },
    });
    const revised = await storage.goals.get(context.scope, goal.goalId);
    timeline.push({ action: 'grant-read-back', at: Date.now(), revision: revised.revision });
    assert.deepEqual(revised.rules, ['recipient:kept'], JSON.stringify(update));
    assert.ok(revised.revision > goal.revision);
    release.resolve();
    const denied = await pending;
    const afterOld = await rows();

    await waitForTurn(old.turn.turnId, ['succeeded']);
    const next = await startRun('new-run');
    const allowed = await send(next.origin, 'kept');
    const replay = await send(next.origin, 'kept');
    const deniedReadback = await outputs.get(context, denied.requestId);
    const receipts = await rows();
    assert.equal(denied.status, 'failed');
    assert.equal(denied.reason, 'channel_unavailable_or_unauthorized');
    assert.equal(deniedReadback.status, 'failed');
    assert.deepEqual(afterOld, []);
    assert.deepEqual(checks[1], {
      runId: old.origin.runId,
      recipient: 'old',
      revision: revised.revision,
      allowed: false,
    });
    assert.equal(allowed.status, 'written');
    assert.equal(replay.requestId, allowed.requestId);
    assert.deepEqual(
      receipts.map(({ receivedAt: _receivedAt, ...identity }) => identity),
      [
        {
          runId: next.origin.runId,
          recipient: 'kept',
          deliveryId: allowed.deliveries[0].deliveryId,
        },
      ],
    );
    assert.ok(receipts[0].receivedAt >= timeline.at(-1).at);
    assert.deepEqual(
      checks.slice(2),
      Array.from({ length: 2 }, () => ({
        runId: next.origin.runId,
        recipient: 'kept',
        revision: revised.revision,
        allowed: true,
      })),
    );
    await archiveNotificationEvidence('PUBLIC-NTF-03', {
      status: 'pass',
      before: { goal, turn: old.turn },
      after: { goal: revised, turn: next.turn },
      authorizationChecks: checks,
      timeline,
      denied: deniedReadback,
      allowed: await outputs.get(context, allowed.requestId),
      replay,
      receiverAfterOldRun: afterOld,
      receiver: receipts,
      observedThrough: Date.now(),
    });
  },
);
