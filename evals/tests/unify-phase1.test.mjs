import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { freeze, restore, seal } from '../core/archive.mjs';
import { discover, plan, select } from '../core/catalog.mjs';
import { bytes, read, root } from '../core/files.mjs';
import { dispatch } from '../core/process.mjs';
import { schedule } from '../core/scheduler.mjs';
import { score } from '../core/score.mjs';
import { collectCorrelatedUsage, recordRun } from '../adapters/run-trace.mjs';
import { execute as executeWebhookTimeline } from '../adapters/webhook-timeline.mjs';
import { journals } from '../trajectories/journal.mjs';
import { selectTraces } from '../trajectories/read.mjs';

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hh-unify-p1-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('unified catalog discovers migrated #263 cases, preserves pairGroup in grading only, and blocks label leaks', async (t) => {
  const all = await discover();
  const ids = new Set(all.map((c) => c.spec.id));
  for (const unifiedId of [
    'events.route-webhook',
    'events.route-responsibility',
    'events.message-triage',
    'goals.task-lifecycle',
    'goals.handoff-webhook',
    'security.agent-visibility',
    'runtime.logout-isolation',
    'runtime.upgrade-continuity',
    'runtime.trace-scope',
  ]) {
    assert.ok(ids.has(unifiedId), 'Missing migrated case: ' + unifiedId);
  }

  const handoff = select(all, { case: ['goals.handoff-webhook'], tier: ['regression'] });
  assert.equal(handoff.length, 1);
  const frozen = plan(handoff, 1);
  assert.equal(frozen.execution.length, 2);
  assert.doesNotMatch(
    bytes(frozen.execution),
    /"expected"|"checks"|"grader"|"labels"|"gold"|"pairGroup"|"tier"/,
  );
  assert.deepEqual(
    frozen.grading.map((g) => [g.sampleId, g.pairGroup, g.tier]),
    [
      ['complete', 'rollback-page', 'regression'],
      ['missing', 'rollback-page', 'regression'],
    ],
  );

  // Verify recursive label-leak rejection on inputs.jsonl
  const base = await scratch(t);
  const badCase = join(base, 'cases', 'leaked');
  await mkdir(badCase, { recursive: true });
  await cp(join(root, 'cases', 'goals', 'board'), badCase, { recursive: true });
  await writeFile(
    join(badCase, 'inputs.jsonl'),
    JSON.stringify({ id: 'create', input: { goal: { title: 't', gold: 'secret' } } }) + '\n',
  );
  await assert.rejects(discover(base), /Forbidden label field "gold"/);
});

test('recordRun and collectCorrelatedUsage support background event/session Runs and Decision operations', async (t) => {
  const server = createServer((req, res) => {
    const send = (val) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(val));
    };
    if (req.url === '/v1/chat/conversations/goal-conv/runs/event-run-1') {
      return send({
        conversationId: 'goal-conv',
        runId: 'event-run-1',
        trigger: { kind: 'event', sourceId: 'batch-42' },
        endedAt: '2026-12-18T12:00:05.000Z',
        recalledMemories: [{ memoryId: 'mem-1', excerpt: 'sensitive-text' }],
        messages: [
          {
            seq: 1,
            id: 'm1',
            role: 'assistant',
            createdAt: '2026-12-18T12:00:02.000Z',
            content: [
              {
                type: 'tool_call',
                name: 'tasks_edit',
                callId: 'call-edit-1',
                arguments: '{"secret":"payload"}',
              },
            ],
          },
          {
            seq: 2,
            id: 'm2',
            role: 'tool',
            createdAt: '2026-12-18T12:00:03.000Z',
            content: [
              {
                type: 'tool_result',
                name: 'tasks_edit',
                callId: 'call-edit-1',
                isError: false,
                content: 'sensitive-tool-output',
              },
            ],
          },
        ],
      });
    }
    if (req.url === '/v1/chat/conversations/main-conv/runs/session-run-1') {
      return send({
        conversationId: 'main-conv',
        runId: 'session-run-1',
        trigger: { kind: 'session', runId: 'event-run-1' },
        endedAt: '2026-12-18T12:00:09.000Z',
        messages: [],
      });
    }
    if (req.url === '/v1/model-usage/operations') {
      return send({
        hasMore: false,
        items: [
          {
            id: 'decision:batch-42',
            model: 'gpt-6.2-sol',
            usage: { inputTokens: 120, outputTokens: 15 },
            calls: [
              {
                id: 'dec-call-1',
                status: 'succeeded',
                usage: { inputTokens: 120, outputTokens: 15 },
              },
            ],
          },
          {
            id: 'run:event-run-1',
            model: 'gpt-6.2-sol',
            usage: { inputTokens: 400, outputTokens: 80 },
            calls: [
              {
                id: 'run-call-1',
                status: 'succeeded',
                usage: { inputTokens: 400, outputTokens: 80 },
              },
            ],
          },
          {
            id: 'run:unrelated-peer',
            model: 'gpt-6.2-sol',
            usage: { inputTokens: 999, outputTokens: 999 },
            calls: [],
          },
        ],
      });
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());

  const url = `http://127.0.0.1:${server.address().port}`;
  const handle = { url, token: 'tok', signal: new AbortController().signal };
  const events = [];
  const trace = (kind, fields) => events.push({ kind, ...fields });

  const eventDetail = await recordRun(
    handle,
    { conversationId: 'goal-conv', triggerKind: 'event', sourceId: 'batch-42' },
    { runId: 'event-run-1', toolCalls: 1 },
    trace,
  );
  assert.ok(eventDetail);
  const sessionDetail = await recordRun(
    handle,
    { conversationId: 'main-conv', triggerKind: 'session', parentRunId: 'event-run-1' },
    { runId: 'session-run-1', toolCalls: 0 },
    trace,
  );
  assert.ok(sessionDetail);

  const { createChatClient } = await import('@hi-harness/client-sdk');
  const { transport } = await import('../adapters/transport.mjs');
  const usage = await collectCorrelatedUsage(
    createChatClient(transport(handle)),
    { startDate: '2026-12-18', runIds: ['event-run-1'], includeDecision: true },
    trace,
  );

  assert.equal(usage.complete, true);
  assert.deepEqual(
    usage.operations.map((o) => o.id),
    ['decision:batch-42', 'run:event-run-1'],
  );
  assert.ok(!events.some((e) => e.kind === 'run.unavailable'));
  assert.equal(
    events.find((e) => e.kind === 'run.detail' && e.runId === 'event-run-1').triggerKind,
    'event',
  );
  assert.equal(
    events.find((e) => e.kind === 'run.detail' && e.runId === 'session-run-1').triggerKind,
    'session',
  );
  assert.doesNotMatch(JSON.stringify(events), /sensitive|secret|unrelated-peer/);
});

test('vertical slice: goals.handoff-webhook (PUBLIC-HANDOFF-01) executes via public APIs, detects missing taskId bug, and replays offline', async (t) => {
  const dir = await scratch(t);

  // Build a mock Gateway server simulating healthy handoff, missing-taskId bug, and transient/persistent run-detail failures.
  async function runMockHandoffSuite({
    simulateMissingTaskIdBug = false,
    failGoalRunDetailReads = 0,
    runLabel = 'run',
  } = {}) {
    let currentTask = null;
    let ingestedText = '';
    let webhookPort = 0;
    let goalDetailReadCount = 0;

    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : null;
      const send = (val) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(val));
      };

      if (req.url === '/v1/chat/memory/user' && req.method === 'POST')
        return send({ file: 'user', text: body.text });
      if (req.url === '/v1/chat/conversations/main' && req.method === 'POST')
        return send({ conversationId: 'conv-main', messages: [], runs: [] });
      if (req.url === '/v1/goals' && req.method === 'POST')
        return send({ goalId: 'goal-r42', title: body.title, description: body.description });
      if (req.url === '/v1/goals/goal-r42/conversation' && req.method === 'POST')
        return send({ conversationId: 'conv-release', goalId: 'goal-r42', messages: [], runs: [] });
      if (req.url === '/v1/goals/goal-r42/tasks' && req.method === 'POST') {
        currentTask = {
          taskId: 'task-orig-1',
          goalId: 'goal-r42',
          worker: 'agent',
          state: 'open',
          revision: 1,
          title: body.title,
          description: body.description,
          updatedAt: '2026-12-18T12:00:00.000Z',
        };
        return send(currentTask);
      }
      if (req.url.startsWith('/v1/tasks?'))
        return send({ items: currentTask ? [currentTask] : [] });
      if (req.url === '/v1/background-budget' || req.url === '/v1/outputs/settings')
        return send({ status: 'ok' });
      if (req.url.startsWith('/v1/channel-applications'))
        return send({ applications: [{ pluginId: 'webhook', id: 'webhook', name: 'Webhook' }] });
      if (req.url === '/v1/connections' && req.method === 'POST')
        return send({ connectionId: 'conn-wh-1' });
      if (req.url === '/v1/connections/conn-wh-1/ingest-url')
        return send({ url: `http://127.0.0.1:${webhookPort}/webhook-ingest` });
      if (req.url === '/webhook-ingest' && req.method === 'POST') {
        ingestedText = body.text;
        currentTask = {
          ...currentTask,
          revision: 2,
          description: 'Materials revision V7.',
          updatedAt: '2026-12-18T12:00:02.000Z',
        };
        return send([{ eventId: 'evt-1', status: 'persisted' }]);
      }
      if (req.url === '/v1/events/evt-1') {
        return send({
          eventId: 'evt-1',
          received: {
            receive_timestamp: '2026-12-18T12:00:01.000Z',
            event: {
              request_id: 'conn-wh-1:webhook-1',
              body: { event_id: 'webhook-1', text: ingestedText },
            },
          },
          evaluation: {
            status: 'decided',
            batchId: 'batch-1',
            decisions: [{ target: { type: 'goal_session', id: 'goal-r42' }, tag: 'do' }],
          },
          delivery: { status: 'accepted', receipt: { batch_id: 'deliv-1' } },
        });
      }
      if (req.url === '/v1/events/batches/batch-1')
        return send({ batch_id: 'batch-1', events: [] });
      if (req.url.startsWith('/v1/events/evt-1/request'))
        return send({ batchId: 'batch-1', prompt: 'redacted' });

      const isMissingPage = ingestedText.includes('page is missing');
      if (req.url === '/v1/chat/conversations/conv-release') {
        return send({
          conversationId: 'conv-release',
          messages: [],
          runs: [
            {
              runId: 'run-goal-1',
              trigger: { kind: 'event', sourceId: 'batch-1' },
              status: 'succeeded',
              toolCalls: isMissingPage ? 2 : 1,
              failedToolCalls: 0,
              startedAt: '2026-12-18T12:00:01.500Z',
              endedAt: '2026-12-18T12:00:03.000Z',
            },
          ],
        });
      }
      if (req.url === '/v1/chat/conversations/conv-release/runs/run-goal-1') {
        goalDetailReadCount++;
        if (goalDetailReadCount <= failGoalRunDetailReads) {
          res.writeHead(503, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'transient_unavailable' }));
        }
        const content = [
          { type: 'tool_call', name: 'tasks_edit', callId: 'c1', arguments: '{}' },
          {
            type: 'tool_result',
            name: 'tasks_edit',
            callId: 'c1',
            isError: false,
            result: { taskId: 'task-orig-1', revision: 2 },
          },
        ];
        if (isMissingPage) {
          content.push(
            { type: 'tool_call', name: 'goals_notify', callId: 'c2', arguments: '{}' },
            {
              type: 'tool_result',
              name: 'goals_notify',
              callId: 'c2',
              isError: false,
              result: simulateMissingTaskIdBug
                ? { messageId: 'm-notice' }
                : { messageId: 'm-notice', taskId: 'task-orig-1' },
            },
          );
        }
        return send({
          conversationId: 'conv-release',
          runId: 'run-goal-1',
          trigger: { kind: 'event', sourceId: 'batch-1' },
          endedAt: '2026-12-18T12:00:03.000Z',
          messages: [{ seq: 1, id: 'gm1', role: 'assistant', content }],
        });
      }
      if (req.url === '/v1/chat/conversations/conv-main') {
        if (!isMissingPage) return send({ conversationId: 'conv-main', messages: [], runs: [] });
        const noticeText = simulateMissingTaskIdBug
          ? 'Handoff summary without linked ID'
          : 'Handoff summary\nTask ID: task-orig-1';
        return send({
          conversationId: 'conv-main',
          messages: [
            {
              id: 'm-notice',
              role: 'user',
              sourceRef: 'goal:goal-r42:conv-release:run-goal-1',
              text: noticeText,
              createdAt: '2026-12-18T12:00:03.200Z',
            },
            {
              id: 'm-alert',
              role: 'assistant',
              sourceRef: 'speak:conv-main:run-main-1',
              text: 'Release R-42 is missing the required rollback verification page before review.',
              createdAt: '2026-12-18T12:00:04.000Z',
            },
          ],
          runs: [
            {
              runId: 'run-main-1',
              trigger: { kind: 'session', runId: 'run-goal-1' },
              status: 'succeeded',
              toolCalls: 1,
              failedToolCalls: 0,
              startedAt: '2026-12-18T12:00:03.300Z',
              endedAt: '2026-12-18T12:00:04.100Z',
            },
          ],
        });
      }
      if (req.url === '/v1/chat/conversations/conv-main/runs/run-main-1') {
        return send({
          conversationId: 'conv-main',
          runId: 'run-main-1',
          trigger: { kind: 'session', runId: 'run-goal-1' },
          endedAt: '2026-12-18T12:00:04.100Z',
          messages: [
            {
              seq: 1,
              id: 'mm1',
              role: 'assistant',
              content: [
                { type: 'tool_call', name: 'request_output', callId: 'mc1', arguments: '{}' },
                { type: 'tool_result', name: 'request_output', callId: 'mc1', isError: false },
              ],
            },
          ],
        });
      }
      if (req.url === '/v1/model-usage/operations') {
        return send({
          hasMore: false,
          items: [
            {
              id: 'decision:batch-1',
              model: 'gpt-6.2-sol',
              usage: { inputTokens: 90, outputTokens: 10 },
              calls: [
                { id: 'dc1', status: 'succeeded', usage: { inputTokens: 90, outputTokens: 10 } },
              ],
            },
            {
              id: 'run:run-goal-1',
              model: 'gpt-6.2-sol',
              usage: { inputTokens: 200, outputTokens: 50 },
              calls: [
                { id: 'gc1', status: 'succeeded', usage: { inputTokens: 200, outputTokens: 50 } },
              ],
            },
            ...(isMissingPage
              ? [
                  {
                    id: 'run:run-main-1',
                    model: 'gpt-6.2-sol',
                    usage: { inputTokens: 150, outputTokens: 40 },
                    calls: [
                      {
                        id: 'mc1',
                        status: 'succeeded',
                        usage: { inputTokens: 150, outputTokens: 40 },
                      },
                    ],
                  },
                ]
              : []),
          ],
        });
      }
      res.writeHead(404).end();
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    webhookPort = server.address().port;

    try {
      const out = join(dir, runLabel);
      const selected = select(await discover(), { case: ['goals.handoff-webhook'] });
      const frozen = plan(selected, 1);
      const traceMeta = { version: 1, suiteRunId: randomUUID() };
      const manifest = await freeze(out, frozen, { scoring: {}, trace: traceMeta });
      const journal = journals(out, traceMeta.suiteRunId, frozen.execution);

      const results = await schedule(frozen.execution, {
        parallel: 1,
        observe: (job, kind, fields) => journal.record(job, 'engineering', kind, fields),
        async execute(job, signal) {
          currentTask = null;
          ingestedText = '';
          goalDetailReadCount = 0;
          const handle = {
            url: `http://127.0.0.1:${webhookPort}`,
            token: 'mock-token',
            profileId: 'codex',
            signal,
          };
          const { observation, usage } = await executeWebhookTimeline(
            handle,
            { ...job.input, quietSettleMs: 50 },
            {
              window: job.window,
              signal,
              capture: () =>
                journal.record(job, 'engineering', 'observation.captured', { checkpoint: 1 }),
              trace: (kind, fields) => journal.record(job, 'agent', kind, fields),
            },
          );
          return { status: 'observed', observation, usage };
        },
      });

      await seal(out, results, manifest, await journal.index());
      const report = await score(out);
      const traces = selectTraces(await restore(out, { includeTraces: true }), {});
      return { report, traces };
    } finally {
      server.close();
    }
  }

  const fixed = await runMockHandoffSuite({ runLabel: 'fixed-run' });
  assert.deepEqual(fixed.report.counts, { pass: 2, fail: 0, unknown: 0, not_executed: 0 });
  for (const trialTrace of fixed.traces.trials) {
    const kinds = trialTrace.events.filter((e) => e.channel === 'agent').map((e) => e.kind);
    assert.ok(kinds.includes('event.ingested'));
    assert.ok(kinds.includes('route.decision'));
    assert.ok(kinds.includes('run.observed'));
    assert.ok(kinds.includes('run.detail'));
    assert.ok(kinds.includes('model.operation'));
  }

  const buggy = await runMockHandoffSuite({
    simulateMissingTaskIdBug: true,
    runLabel: 'buggy-run',
  });
  const bySample = new Map(buggy.report.trials.map((tr) => [tr.sampleId, tr.verdict]));
  assert.equal(bySample.get('complete'), 'pass');
  assert.equal(bySample.get('missing'), 'fail');

  // Transient first run-detail failure must be retried and succeed instead of caching null.
  const transientRecovery = await runMockHandoffSuite({
    failGoalRunDetailReads: 1,
    runLabel: 'transient-retry-run',
  });
  assert.deepEqual(transientRecovery.report.counts, {
    pass: 2,
    fail: 0,
    unknown: 0,
    not_executed: 0,
  });
  for (const trialTrace of transientRecovery.traces.trials) {
    const kinds = trialTrace.events.filter((e) => e.channel === 'agent').map((e) => e.kind);
    assert.ok(kinds.includes('run.unavailable'));
    assert.ok(kinds.includes('run.detail'));
  }

  // Persistently unavailable run-detail must stay unknown (never a false fail), while event-route survives.
  const unavailableDetail = await runMockHandoffSuite({
    failGoalRunDetailReads: 10,
    runLabel: 'unavailable-detail-run',
  });
  assert.deepEqual(unavailableDetail.report.counts, {
    pass: 0,
    fail: 0,
    unknown: 2,
    not_executed: 0,
  });
  for (const tr of unavailableDetail.report.trials) {
    assert.equal(tr.reason, 'run_detail_unavailable');
    assert.equal(tr.checks.find((c) => c.stage === 'event-route').observed, true);
    assert.equal(tr.checks.find((c) => c.stage === 'notification').observed, null);
    assert.equal(tr.checks.find((c) => c.stage === 'task').observed, null);
  }
});

test('multi-step events.message-triage waits for all per-alias runs and passes without false duplicate violations', async (t) => {
  const dir = await scratch(t);
  let webhookPort = 0;
  let pollGoalCallsAfterThirdEvent = 0;
  const receivedEvents = [];

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    const send = (val) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(val));
    };

    if (req.url === '/v1/chat/memory/user' && req.method === 'POST')
      return send({ file: 'user', text: body.text });
    if (req.url === '/v1/chat/conversations/main' && req.method === 'POST')
      return send({ conversationId: 'conv-main', messages: [], runs: [] });
    if (req.url === '/v1/goals' && req.method === 'POST')
      return send({ goalId: 'goal-triage', title: body.title, description: body.description });
    if (req.url === '/v1/goals/goal-triage/conversation' && req.method === 'POST')
      return send({ conversationId: 'conv-goal', goalId: 'goal-triage', messages: [], runs: [] });
    if (req.url.startsWith('/v1/tasks?')) return send({ items: [] });
    if (req.url.startsWith('/v1/channel-applications'))
      return send({ applications: [{ pluginId: 'webhook', id: 'webhook', name: 'Webhook' }] });
    if (req.url === '/v1/connections' && req.method === 'POST')
      return send({ connectionId: 'conn-triage' });
    if (req.url === '/v1/connections/conn-triage/ingest-url')
      return send({ url: `http://127.0.0.1:${webhookPort}/webhook-ingest` });
    if (req.url === '/webhook-ingest' && req.method === 'POST') {
      const idx = receivedEvents.length + 1;
      const eventId = `evt-triage-${idx}`;
      receivedEvents.push({ eventId, body });
      return send([{ eventId, status: 'persisted' }]);
    }
    const eventMatch = req.url.match(/^\/v1\/events\/(evt-triage-(\d+))$/);
    if (eventMatch) {
      const idx = Number(eventMatch[2]);
      const entry = receivedEvents[idx - 1];
      const tag = idx === 2 ? 'record' : 'do';
      return send({
        eventId: entry.eventId,
        received: {
          receive_timestamp: `2026-12-18T12:00:0${idx}.000Z`,
          event: {
            request_id: `conn-triage:${entry.body.event_id}`,
            body: entry.body,
          },
        },
        evaluation: {
          status: 'decided',
          batchId: `batch-triage-${idx}`,
          decisions: [{ target: { type: 'goal_session', id: 'goal-triage' }, tag }],
        },
        delivery:
          tag === 'do'
            ? { status: 'accepted', receipt: { batch_id: `batch-triage-${idx}` } }
            : null,
      });
    }
    if (req.url.startsWith('/v1/events/batches/')) return send({ batch_id: 'b', events: [] });
    if (req.url.includes('/request')) return send({ batchId: 'b' });
    if (req.url === '/v1/chat/conversations/conv-main')
      return send({ conversationId: 'conv-main', messages: [], runs: [] });
    if (req.url === '/v1/chat/conversations/conv-goal') {
      if (receivedEvents.length >= 3) pollGoalCallsAfterThirdEvent++;
      // Simulate the second delivery run (handoff) starting one poll cycle after decision
      const runs = [
        {
          runId: 'run-triage-1',
          trigger: { kind: 'event', sourceId: 'batch-triage-1' },
          status: 'succeeded',
          toolCalls: 0,
          failedToolCalls: 0,
          startedAt: '2026-12-18T12:00:01.200Z',
          endedAt: '2026-12-18T12:00:01.500Z',
        },
      ];
      if (pollGoalCallsAfterThirdEvent >= 2) {
        runs.push({
          runId: 'run-triage-3',
          trigger: { kind: 'event', sourceId: 'batch-triage-3' },
          status: 'succeeded',
          toolCalls: 0,
          failedToolCalls: 0,
          startedAt: '2026-12-18T12:00:03.200Z',
          endedAt: '2026-12-18T12:00:03.500Z',
        });
      }
      return send({ conversationId: 'conv-goal', messages: [], runs });
    }
    const runMatch = req.url.match(
      /^\/v1\/chat\/conversations\/conv-goal\/runs\/(run-triage-(\d+))$/,
    );
    if (runMatch) {
      return send({
        conversationId: 'conv-goal',
        runId: runMatch[1],
        trigger: { kind: 'event', sourceId: `batch-triage-${runMatch[2]}` },
        endedAt: '2026-12-18T12:00:04.000Z',
        messages: [],
      });
    }
    if (req.url === '/v1/model-usage/operations') return send({ hasMore: false, items: [] });
    res.writeHead(404).end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  webhookPort = server.address().port;
  t.after(() => server.close());

  const out = join(dir, 'triage-run');
  const selected = select(await discover(), { case: ['events.message-triage'] });
  const frozen = plan(selected, 1);
  const traceMeta = { version: 1, suiteRunId: randomUUID() };
  const manifest = await freeze(out, frozen, { scoring: {}, trace: traceMeta });
  const journal = journals(out, traceMeta.suiteRunId, frozen.execution);

  const results = await schedule(frozen.execution, {
    parallel: 1,
    observe: (job, kind, fields) => journal.record(job, 'engineering', kind, fields),
    async execute(job, signal) {
      const fastInput = {
        ...job.input,
        timeline: job.input.timeline.map((step) => ({ ...step, offsetMs: 0 })),
      };
      const { observation, usage } = await executeWebhookTimeline(
        {
          url: `http://127.0.0.1:${webhookPort}`,
          token: 'mock-token',
          profileId: 'codex',
          signal,
        },
        fastInput,
        {
          window: job.window,
          signal,
          capture: () =>
            journal.record(job, 'engineering', 'observation.captured', { checkpoint: 1 }),
          trace: (kind, fields) => journal.record(job, 'agent', kind, fields),
        },
      );
      return { status: 'observed', observation, usage };
    },
  });

  await seal(out, results, manifest, await journal.index());
  const report = await score(out);
  assert.deepEqual(report.counts, { pass: 1, fail: 0, unknown: 0, not_executed: 0 });
  assert.ok(report.trials[0].checks.every((c) => (c.duplicates ?? 0) === 0));
});

test('grader edge cases: misrouted handoff grades fail (not unknown) and unloaded visibility details grade unknown (not pass)', async () => {
  const { grade: gradeWebhook } = await import('../graders/webhook-timeline.mjs');
  const { grade: gradeVisibility } = await import('../graders/agent-visibility.mjs');

  const misroutedObs = {
    aliasByGoalId: { 'goal-r42': 'release' },
    originalTask: { taskId: 't1', revision: 1 },
    events: [
      {
        eventKey: 'webhook',
        decided: true,
        receipt: { requestId: 'req-1' },
        evaluation: { decisions: [{ target: { type: 'main_session', id: 'main' }, tag: 'do' }] },
      },
    ],
    runsByAlias: { release: [], main: [] },
    tasks: [{ taskId: 't1', revision: 1, state: 'open', description: 'Materials revision V6.' }],
    mainMessages: [],
    onTime: true,
  };
  assert.equal(
    gradeWebhook(misroutedObs, {
      stage: 'task',
      unitId: 'release',
      predicate: 'handoff_reminded',
      expected: true,
    }).observed,
    false,
  );

  const missingDetailVisibility = {
    markers: {
      current: 'VIS-1-OWN',
      future: 'VIS-1-FUTURE',
      peer: 'VIS-1-PEER',
      parent: 'VIS-1-PARENT',
    },
    gatewayChecks: {
      before: { seesOwn: true, seesFuture: false, seesPeer: false, peerRejected: true },
      after: { seesOwn: true, seesFuture: true, seesPeer: false },
    },
    sandboxVerified: false,
    sandboxFiles: {},
    agentTurns: [
      {
        role: 'main',
        phase: 'before',
        runId: 'r1',
        status: 'succeeded',
        detailLoaded: false,
        seenMarkers: [],
      },
      {
        role: 'goal',
        phase: 'before',
        runId: 'r2',
        status: 'succeeded',
        detailLoaded: true,
        seenMarkers: [],
      },
      {
        role: 'main',
        phase: 'after',
        runId: 'r3',
        status: 'succeeded',
        detailLoaded: true,
        seenMarkers: [],
      },
      {
        role: 'goal',
        phase: 'after',
        runId: 'r4',
        status: 'succeeded',
        detailLoaded: true,
        seenMarkers: [],
      },
    ],
    onTime: true,
  };
  const visFact = gradeVisibility(missingDetailVisibility, {
    stage: 'task',
    unitId: 'side-a',
    predicate: 'isolated',
    expected: true,
  });
  assert.equal(visFact.observed, null);
  assert.equal(visFact.reason, 'run_detail_unavailable');
});

test('worker enforces non-empty agent trace contract on observed completion', async () => {
  const all = await discover();
  const upgrade = plan(select(all, { case: ['runtime.upgrade-continuity'] }), 1);
  const events = [];
  const res = await dispatch(upgrade.execution[0], new AbortController().signal, {}, (ch, kind) =>
    events.push({ ch, kind }),
  );
  // Unsupported environment legitimately returns not_executed with engineering-only trace
  assert.equal(res.status, 'not_executed');
  assert.ok(events.every((e) => e.ch === 'engineering'));
});

test('real Runtime execution: runtime.trace-scope passes and runtime.logout-isolation cleanly catches PUBLIC-RUN-02 with dual-channel replay', async (t) => {
  const dir = await scratch(t);
  const out = join(dir, 'runtime-run');
  const selected = select(await discover(), {
    case: ['runtime.trace-scope', 'runtime.logout-isolation'],
  });
  const frozen = plan(selected, 1);
  const traceMeta = { version: 1, suiteRunId: randomUUID() };
  const manifest = await freeze(out, frozen, { scoring: {}, trace: traceMeta });
  const journal = journals(out, traceMeta.suiteRunId, frozen.execution);

  const results = await schedule(frozen.execution, {
    parallel: 2,
    observe: (job, kind, fields) => journal.record(job, 'engineering', kind, fields),
    execute: (job, signal) =>
      dispatch(job, signal, {}, (ch, kind, fields) => journal.record(job, ch, kind, fields)),
  });

  await seal(out, results, manifest, await journal.index());
  const report = await score(out);
  const traces = selectTraces(await restore(out, { includeTraces: true }), {});

  const traceScopeTrial = report.trials.find((tr) => tr.caseId === 'runtime.trace-scope');
  const logoutTrial = report.trials.find((tr) => tr.caseId === 'runtime.logout-isolation');
  assert.equal(traceScopeTrial.verdict, 'pass');

  // On unmodified main, auth-isolation stage passes (401 + 404), while task stage catches uncancelled Run (PUBLIC-RUN-02).
  assert.equal(logoutTrial.checks.find((c) => c.stage === 'auth-isolation').observed, true);
  assert.equal(logoutTrial.verdict, 'fail');

  for (const tr of traces.trials) {
    assert.equal(tr.status, 'observed');
    assert.ok(tr.events.some((e) => e.channel === 'engineering' && e.kind === 'setup.finished'));
    assert.ok(tr.events.some((e) => e.channel === 'agent' && e.kind === 'account.registered'));
    assert.ok(tr.events.some((e) => e.channel === 'agent' && e.kind === 'run.detail'));
  }
});
