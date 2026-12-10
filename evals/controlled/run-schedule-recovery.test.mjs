import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import { createSchedulerService } from '../../packages/scheduler/dist/index.js';
import { createGoalToolService } from '../../packages/tools/dist/index.js';
import { createGoalDefaultSchedules } from '../../apps/runtime-service/dist/bootstrap/goals/goal-default-schedules.js';
import { createScheduledConversationRouting } from '../../apps/runtime-service/dist/bootstrap/events/event-processing.js';

test(
  'PUBLIC-RUN-01: restore the partially registered plans once and preserve pause and deletion',
  { timeout: 12_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-eval-run01-'));
    const ctx = {
      scope: { tenantId: 'eval', accountId: 'run01', agentId: 'default' },
      principalId: 'run01',
      requestId: 'run01',
      traceId: 'run01',
    };
    let storage, conversations, scheduler, defaults;
    let interrupted = false;
    let clock = Date.now();
    const deliveries = [];
    async function open(injectRegistrationFailure = false) {
      storage = await openSqliteStorage({ dataRoot: root });
      conversations = createConversationService({
        storage,
        runtimeProfileId: 'fixture',
        authorizeDispatch: async () => {},
      });
      scheduler = createSchedulerService({
        storage,
        now: () => clock,
        ingest: async () => assert.fail('Unexpected Decision route'),
        ...createScheduledConversationRouting(storage, {
          ...conversations,
          async enqueueBackground(context, input) {
            deliveries.push(input);
            return conversations.enqueueBackground(context, input);
          },
        }),
      });
      defaults = createGoalDefaultSchedules({
        storage,
        conversations,
        goalsRoot: join(root, 'goals'),
        now: () => clock,
        scheduler: injectRegistrationFailure
          ? {
              ...scheduler,
              async create(...args) {
                if (interrupted)
                  throw new Error('Synthetic interruption before the next registration');
                const plan = await scheduler.create(...args);
                interrupted = true;
                return plan;
              },
            }
          : scheduler,
      });
    }
    async function close() {
      await defaults?.close();
      await scheduler?.close();
      await conversations?.close();
      await storage?.close();
    }
    await open(true);
    t.after(async () => {
      await close();
      await rm(root, { recursive: true, force: true });
    });
    // Inject a single failed registration. All later scheduling uses the unmodified port.
    async function restart() {
      await close();
      await open();
      await defaults.resume(ctx);
    }
    const main = await conversations.main(ctx);
    const result = await createGoalToolService(storage, { onGoalCreated: defaults.created }).invoke(
      ctx,
      {
        name: 'goals_create',
        runId: 'fixture',
        callId: 'run01-create',
        input: {
          title: 'PUBLIC-RUN-01 synthetic Goal',
          description: 'Verify maintenance schedule recovery',
          kind: 'outcome',
          homeConversationId: main.conversationId,
        },
      },
    );
    assert.equal(result.isError, false, JSON.stringify(result));
    const { goalId, revision } = result.output;
    const list = async () =>
      (await scheduler.list(ctx, { goalId, state: 'all', limit: 100 })).items;
    const partial = await list();
    await restart();
    const recovered = await list();
    await restart();
    const restarted = await list();
    const review = restarted.find((plan) => plan.rule.expression === '0 20 * * *');
    assert.ok(review, JSON.stringify(restarted));
    const manuallyPaused = restarted.find((plan) => plan.scheduleId !== review.scheduleId);
    const deleted = restarted.find(
      (plan) => ![review.scheduleId, manuallyPaused.scheduleId].includes(plan.scheduleId),
    );
    await scheduler.update(ctx, manuallyPaused.scheduleId, manuallyPaused.version, {
      state: 'paused',
    });
    await scheduler.delete(ctx, deleted.scheduleId, deleted.version);
    await storage.goals.update(ctx.scope, {
      goalId,
      expectedRevision: revision,
      patch: { state: 'paused' },
    });
    await defaults.changed(ctx, goalId);
    await restart();
    clock = Date.parse(review.nextFireAt);
    await scheduler.processDue(ctx);
    const final = await list();
    const goal = await storage.goals.get(ctx.scope, goalId);
    const snapshot = await conversations.snapshot(ctx);
    const evidence = {
      goalId,
      result,
      partial,
      recovered,
      restarted,
      manuallyPaused,
      deleted,
      clock,
      goal,
      final,
      deliveries,
      turns: snapshot.turns,
    };
    if (process.env.HH_EVAL_EVIDENCE)
      await writeFile(
        join(process.env.HH_EVAL_EVIDENCE, 'PUBLIC-RUN-01.json'),
        JSON.stringify(evidence, null, 2) + '\n',
      );
    const ids = (rows) => rows.map((row) => row.scheduleId).sort();
    assert.deepEqual(result.output.warnings, ['trigger_registration_failed']);
    assert.equal(partial.length, 1);
    assert.equal(recovered.length, 3);
    assert.equal(new Set(ids(recovered)).size, 3);
    assert.ok(ids(recovered).includes(partial[0].scheduleId));
    assert.deepEqual(ids(restarted), ids(recovered));
    assert.equal(goal.state, 'paused');
    assert.deepEqual(ids(final), [manuallyPaused.scheduleId, review.scheduleId].sort());
    assert.equal(
      final.find((plan) => plan.scheduleId === manuallyPaused.scheduleId).state,
      'paused',
    );
    assert.deepEqual(deliveries, []);
    assert.deepEqual(snapshot.turns, []);
  },
);
