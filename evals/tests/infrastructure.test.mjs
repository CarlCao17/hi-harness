import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { discoverCases, selectCases } from '../harness/catalog.mjs';
import { schedule } from '../harness/scheduler.mjs';
import { openTrialEnvironment } from '../harness/trial-environment.mjs';
import { scoreControlledTest } from '../harness/controlled-score.mjs';
import { runIdentity } from '../harness/controlled-graders.mjs';
import { writeJson } from '../harness/files.mjs';

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'hh-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function add(root, folder, id, suites) {
  const dir = join(root, folder);
  await mkdir(dir, { recursive: true });
  await writeJson(join(dir, 'case.json'), {
    id,
    revision: 1,
    suites,
    executor: 'v4',
    environment: 'webhook',
    profile: 'codex',
    testScript: './script.mjs',
    grader: './grader.mjs',
  });
  await writeJson(join(dir, 'inputs.json'), [
    { id: 'b', timeline: [{}] },
    { id: 'a', timeline: [{}] },
  ]);
  await writeJson(join(dir, 'gt.json'), { a: { target: 'one' }, b: { target: 'two' } });
  for (const file of ['script.mjs', 'grader.mjs'])
    await writeFile(join(dir, file), "throw Error('must not be imported during discovery');");
  return dir;
}

test('directory discovery joins labels by ID and intersects case and suite filters', async (t) => {
  const root = await scratch(t);
  const dir = await add(root, 'new/group', 'Z', ['routing', 'fast']);
  await symlink(dir, join(root, 'alias'));
  const [first] = await discoverCases(root);
  assert.equal(first.definition.grader, 'new/group/grader.mjs');
  assert.deepEqual(
    first.definition.variants.map((v) => v.gold.target),
    ['two', 'one'],
  );
  await add(root, 'other', 'A', ['goal']);
  await writeJson(join(dir, 'gt.json'), { a: { target: 'changed' }, b: { target: 'two' } });
  const entries = await discoverCases(root);
  assert.deepEqual(
    entries.map((e) => e.id),
    ['A', 'Z'],
  );
  assert.notEqual(first.definitionSha256, entries[1].definitionSha256);
  assert.deepEqual(selectCases(entries, { suite: ['routing', 'goal'], case: ['A'] }), [entries[0]]);
  assert.deepEqual(selectCases(entries, { suite: ['fast', 'routing'] }), [entries[1]]);
  assert.throws(() => selectCases(entries, { suite: ['missing'] }), /Unknown suite/);
  assert.throws(
    () => selectCases(entries, { suite: ['goal'], case: ['Z'] }),
    /Empty case selection/,
  );
  await add(root, 'duplicate', 'A', ['goal']);
  await assert.rejects(discoverCases(root), /Duplicate Case/);
});

test('invalid GT, duplicate samples and linked files are rejected before dispatch', async (t) => {
  const root = await scratch(t);
  const dir = await add(root, 'case', 'F', ['routing']);
  await writeJson(join(dir, 'gt.json'), { a: { target: 'one' }, c: { target: 'two' } });
  await assert.rejects(discoverCases(root), /Input and GT/);
  await writeJson(join(dir, 'inputs.json'), [{ id: 'a' }, { id: 'a' }]);
  await assert.rejects(discoverCases(root), /duplicate sample/);
  await rm(join(dir, 'gt.json'));
  await symlink(join(dir, 'inputs.json'), join(dir, 'gt.json'));
  await assert.rejects(discoverCases(root), /regular file/);
});

test('a stopped scheduler drains admitted jobs and never starts queued jobs', async () => {
  for (const throws of [false, true]) {
    const started = [],
      finished = [],
      errors = [];
    await schedule([1, 2, 3], {
      parallel: 2,
      async execute(id) {
        started.push(id);
        if (id === 1) {
          if (throws) throw Error('aborted');
          return false;
        }
        await delay(15);
        finished.push(id);
      },
      onError: (id, e) => errors.push([id, e.message]),
    });
    assert.deepEqual(started, [1, 2]);
    assert.deepEqual(finished, [2]);
    assert.deepEqual(errors, throws ? [[1, 'aborted']] : []);
  }
});

test('trial adapter limits product access and closes once even after an early flush', async (t) => {
  const slotDir = await scratch(t);
  const trial = { admission: { trialId: 'trial', claimedAt: new Date().toISOString() } };
  const window = { deadlineAfterReceiptMs: 50, sealAfterReceiptMs: 60, wallTimeoutMs: 10000 };
  let stops = 0;
  const requests = [];
  const active = await openTrialEnvironment(
    { kind: 'goal-task', trial, slotDir, window },
    async (options) => {
      assert.ok(options.sessions.goal.toolNames.includes('tasks_edit'));
      assert.deepEqual(options.sessions.main.toolNames, []);
      assert.equal(options.standardShell, false);
      assert.equal(options.selectRequest('unrelated'), false);
      return {
        storage: {},
        context: {},
        request: (...args) => requests.push(args),
        close() {
          stops++;
        },
      };
    },
  );
  assert.deepEqual(Object.keys(active.environment), ['clock']);
  assert.equal('storage' in active.adapter, false);
  assert.equal('context' in active.adapter, false);
  await active.adapter.disableReminders();
  assert.deepEqual(requests, [
    ['/v1/background-budget', 'POST', { limit: null, remindersEnabled: false }],
  ]);
  await Promise.all([active.adapter.flushSessions(), active.close()]);
  assert.equal(stops, 1);
});

test('a successful notification capture can fail its independent grader or lack evidence', async (t) => {
  const dir = await scratch(t);
  const definition = { id: 'example', grader: 'notification' };
  const sample = {
    id: 'silent',
    name: 'observe',
    evidence: ['proof.json'],
    input: { review: 'suppress' },
    expected: { status: 'suppressed', desktop: 0, main: 0 },
  };
  const evaluate = async () =>
    (await scoreControlledTest(dir, definition, sample, 'trial', 0)).verdict;
  await writeFile(join(dir, 'test.tap'), 'ok 1 - observe\n# pass 1\n# fail 0\n');
  assert.equal(await evaluate(), 'unknown');
  const proof = {
    id: 'example',
    variantId: 'silent',
    observedThrough: 3,
    window: { t0: 0, deadlineAt: 2, sealAt: 3 },
    history: { items: [] },
    receiver: [],
    reviews: [{ prompt: 'source hello' }],
    source: { messageId: 'source', text: 'hello' },
    outputs: [
      {
        status: 'suppressed',
        deliveries: [],
        requestId: 'r',
        candidate: { content: { text: 'hello' } },
      },
    ],
    submissions: [
      { result: { output: { requestId: 'r' } }, input: { content: { text: 'hello' } } },
    ],
    idle: true,
    scheduled: [],
  };
  await writeJson(join(dir, 'proof.json'), proof);
  assert.equal(await evaluate(), 'pass');
  sample.expected.desktop = 1;
  assert.equal(await evaluate(), 'fail');
  proof.observedThrough = 1;
  await writeJson(join(dir, 'proof.json'), proof);
  assert.equal(await evaluate(), 'unknown');
});

test('run identity requires matching independent evidence', () => {
  const verify = (runId) =>
    runIdentity({
      value: { run: { runId: 'r' }, turnRead: { value: { runId } } },
      required: ['run', 'turnRead'],
    });
  assert.equal(verify('r'), 'pass');
  assert.equal(verify('other'), 'fail');
  assert.equal(verify(undefined), 'unknown');
});

test('Webhook admission is scoped to the exact request before ingress', async (t) => {
  const slotDir = await scratch(t);
  let select, body, selected;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    body = JSON.parse(raw);
    selected = select('connection:' + body.event_id);
    res.end(JSON.stringify([{ eventId: 'event', status: 'persisted' }]));
  });
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  t.after(() => server.close());
  const trial = { admission: { trialId: 'trial', claimedAt: new Date().toISOString() } };
  const window = { deadlineAfterReceiptMs: 50, sealAfterReceiptMs: 60, wallTimeoutMs: 10000 };
  const active = await openTrialEnvironment(
    { kind: 'triage', slotDir, trial, window },
    async (options) => {
      select = options.selectRequest;
      return {
        chat: {
          channelApplications: () => ({ applications: [{ pluginId: 'webhook' }] }),
          addChannel: () => ({ connectionId: 'connection' }),
          channelIngressUrl: () => ({ url: 'http://127.0.0.1:' + server.address().port }),
        },
        request(path) {
          assert.equal(path, '/v1/events/event');
          return {
            received: {
              event: { body, request_id: 'connection:trial-1' },
              receive_timestamp: trial.admission.claimedAt,
            },
          };
        },
        close() {},
      };
    },
  );
  t.after(active.close);
  const webhook = await active.adapter.openWebhook();
  assert.equal(select('connection:trial-1'), false);
  const receipt = await webhook.send({ event_id: 'trial-1', text: 'Synthetic event' });
  assert.equal(selected, true);
  assert.equal(receipt.requestId, 'connection:trial-1');
  assert.equal(select('connection:trial-2'), false);
  assert.equal(select('other:trial-1'), false);
});
