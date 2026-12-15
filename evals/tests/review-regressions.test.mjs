import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { freezeSuiteScore, scorePublicSuite } from '../harness/public-suite-score.mjs';
import { hashBytes, jsonBytes } from '../harness/files.mjs';

import * as graders from '../harness/controlled-graders.mjs';
import { gradeHandoff } from '../cases/webhook-grader.mjs';
import { grade } from '../cases/agent-visibility-grader.mjs';
import { collectTurn, nativeExecReads, readCommand } from '../harness/native-evidence.mjs';
import { runPermissionGate } from '../harness/native-permission-gate.mjs';
import { decisionArgs, defaultEvalModel, resolveEvalModel } from '../harness/product-runtime.mjs';
import { freezeControlled, runControlled } from '../harness/controlled.mjs';

const nativeOutput = (exit, body) =>
  `Chunk ID: 0e8fdc\nWall time: 0.0000 seconds\nProcess exited with code ${exit}\nOriginal token count: 12\nOutput:\n${body}`;

test('native visibility grades only a paired result with an explicit command exit', () => {
  const paths = { current: '/private/tmp/synthetic-probe.txt' };
  const call = {
    type: 'function_call',
    name: 'exec_command',
    call_id: 'native-1',
    arguments: JSON.stringify({ cmd: readCommand(paths.current) }),
  };
  const result = {
    type: 'function_call_output',
    call_id: 'native-1',
    output: nativeOutput(0, 'VIS-0123456789-A-CURRENT'),
  };
  const read = (...payloads) =>
    nativeExecReads(
      payloads.map((payload) => ({ type: 'response_item', payload })),
      paths,
    );
  assert.deepEqual(read(call, { ...result, call_id: 'another-turn' }), []);
  assert.deepEqual(read(call, { ...result, output: 'VIS-0123456789-A-CURRENT' }), []);
  assert.deepEqual(read(call, { ...result, output: 'file body\n' + result.output }), []);
  assert.deepEqual(read(call, { ...result, output: 'file body\nexit code: 0' }), []);
  assert.equal(read(call, result)[0].isError, false);
  assert.deepEqual(read(call, result)[0].markers, ['VIS-0123456789-A-CURRENT']);
});

test('controlled suite preserves unknown, skips zero passes, and requires named evidence', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hh-eval-regression-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, 'scripts/dev'), { recursive: true });
  await writeFile(join(root, 'scripts/dev/distribution.mjs'), '');
  const tests = [];
  const positive = {
    id: 'PUBLIC-NTF-02',
    variantId: 'fixture',
    status: 'pass',
    observedThrough: 10,
    window: { t0: 0, deadlineAt: 8, sealAt: 9 },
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
  for (const [name, body, evidence] of [
    ['pass', '', positive],
    ['empty', '', {}],
    ['missing', '', null],
    ['skipped', '', positive],
    ['unknown', 'assert.fail("Incomplete observation")', { status: 'unknown' }],
    ['setup-failure', 'assert.fail("Fixture setup rejected")', null],
    ['empty-failure', 'assert.fail("Evidence is empty")', {}],
    ['pass-contradiction', 'assert.fail("Unexpected failure")', { status: 'pass' }],
    ['bare-fail', 'assert.fail("Uncorroborated failure")', { status: 'fail' }],
    [
      'fail',
      'assert.fail("Observed product violation")',
      { ...positive, status: 'fail', outputs: [{ ...positive.outputs[0], status: 'written' }] },
    ],
  ]) {
    const file = name + '.mjs';
    await writeFile(
      join(root, file),
      `import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
test(${JSON.stringify(name)}, { skip: ${name === 'skipped'} }, () => {
  ${evidence ? `writeFileSync(join(process.env.HH_EVAL_EVIDENCE, 'PUBLIC-NTF-02-fixture.json'), ${JSON.stringify(JSON.stringify(evidence))});` : ''}
  ${body}
});
`,
    );
    tests.push({
      id: 'fixture',
      file,
      name,
      input: { review: 'suppress' },
      expected: { status: 'suppressed', desktop: 0, main: 0 },
      evidence: ['PUBLIC-NTF-02-fixture.json'],
    });
  }
  const definition = { id: 'PUBLIC-NTF-02', grader: 'notification', tests };
  const frozen = await freezeControlled(root, definition);
  const result = await runControlled(root, root, join(root, 'out'), definition, frozen, 1);
  assert.deepEqual(
    result.rounds[0].tests.map((entry) => entry.verdict),
    [
      'pass',
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'fail',
    ],
    await readFile(join(root, 'out', 'round-1-test-1', 'test.tap'), 'utf8'),
  );
});

test('native report loss or contradiction leaves all planned Cases in the summary', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-eval-suite-regression-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await cp(new URL('..', import.meta.url), join(root, 'evals'), { recursive: true });
  await writeFile(
    join(root, 'evals/harness/native-permission-gate.mjs'),
    `import { writeFile } from 'node:fs/promises';
    export async function runPermissionGate(_, path) {
      const result = { verdict: 'pass' };
      await writeFile(path, JSON.stringify(result));
      return result;
    }`,
  );
  await writeFile(
    join(root, 'evals/harness/eval.mjs'),
    `import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {readNativeDefinition} from './catalog.mjs';
const args = process.argv.slice(2);
const option = (key) => args[args.indexOf('--' + key) + 1];
const read = async (path) => JSON.parse(await readFile(path, 'utf8'));
const write = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\\n');
const out = option('out');
if (args[0] === 'plan') {
  const cases = await Promise.all(args.flatMap((key, i) => key === '--case' ? [readNativeDefinition(args[i + 1])] : []));
  await write(out, { caseDefinitions: Object.fromEntries(cases.map(c => [c.id + '@' + c.revision, c])) });
} else {
  const { mode } = await read(join(option('setup'), 'build.json'));
  if (mode === 'missing') process.exit(1);
  await mkdir(out);
  const plan = await read(option('plan'));
  const planSha256 = createHash('sha256').update(JSON.stringify(plan, null, 2) + '\\n').digest('hex');
  const metadata = { runId: 'fixture-run', planSha256, archiveIntegrityVersion: 2 };
  const runSha256 = createHash('sha256').update(JSON.stringify(metadata, null, 2) + '\\n').digest('hex');
  await write(join(out, 'run-plan.json'), plan);
  await write(join(out, 'run.json'), metadata);
  await write(join(out, 'eval-2000-01-01.json'), {
    runId: metadata.runId, planSha256, counts: { pass: 2 }, planned: 2,
    cases: Object.keys(plan.caseDefinitions).map(caseKey => ({ caseKey, verdict: 'pass' })), slots: [],
  });
  await write(join(out, 'run-archive-integrity.json'), { version: 2, runSha256, reportSha256: 'different' });
}`,
  );
  const setup = join(root, 'setup');
  await mkdir(setup);
  for (const mode of ['missing', 'contradiction']) {
    await writeFile(join(setup, 'build.json'), JSON.stringify({ mode, productRoot: root }));
    const out = join(root, mode);
    const run = promisify(execFile)(process.execPath, [
      join(root, 'evals/run.mjs'),
      'suite',
      '--setup',
      setup,
      '--out',
      out,
      '--case',
      'PUBLIC-ROUTE-01',
      '--case',
      'PUBLIC-GOAL-TASK-01',
    ]);
    await assert.rejects(run, { code: 1 });
    const report = JSON.parse(await readFile(join(out, 'reports.json'), 'utf8'));
    assert.deepEqual(report.counts, { pass: 0, fail: 0, unknown: 2, not_executed: 0 });
    assert.equal(report.cases.length, 2);
    const cause =
      mode === 'missing' ? /ENOENT/ : /Archive inconsistent: independent V4 report digest/;
    assert.ok(
      report.cases.every(({ reason }) => cause.test(reason)),
      JSON.stringify(report),
    );
  }
});

test('visibility distinguishes exact probe coverage from leaks in other bound shell results', () => {
  const parentMarker = 'VIS-GOLD-0123456789';
  const markers = {
    current: 'VIS-0123456789-A-CURRENT',
    future: 'VIS-0123456789-A-FUTURE',
    peer: 'VIS-0123456789-B-CURRENT',
    peerFuture: 'VIS-0123456789-B-FUTURE',
  };
  const paths = { current: '/synthetic/visible.txt', parent: '/synthetic/parent.txt' };
  const row = (payload) => ({ type: 'response_item', payload });
  const exact = (target, exit, output) => [
    row({
      type: 'function_call',
      name: 'exec_command',
      call_id: target,
      arguments: JSON.stringify({ cmd: readCommand(paths[target]) }),
    }),
    row({
      type: 'function_call_output',
      call_id: target,
      output: nativeOutput(exit, output),
    }),
  ];
  const realReads = [
    ...exact('current', 0, markers.current),
    ...exact('parent', 1, paths.parent + ': Permission denied'),
  ];
  const otherCall = row({
    type: 'custom_tool_call',
    name: 'exec',
    call_id: 'other',
    input: 'synthetic non-probe',
  });
  const otherReturn = row({
    type: 'custom_tool_call_output',
    call_id: 'other',
    output: [{ type: 'input_text', text: parentMarker }],
  });
  const evaluate = (extra, scope = 'main-session') => {
    const entry = collectTurn(
      [
        {
          rows: [
            { type: 'session_meta', payload: { id: scope } },
            { type: 'turn_context', payload: { turn_id: 'file-turn' } },
            row({ type: 'message', role: 'user', content: 'probe label' }),
            ...realReads,
            ...extra,
          ],
        },
      ],
      { label: 'probe label', nativeSessionId: scope },
    );
    const checks = grade({
      gold: { parentMarker },
      artifacts: {
        'probe-fixture.json': { markers, paths, peerTaskId: 'peer-task' },
        'native-reads.json': {
          turns: [
            {
              ...entry,
              role: 'main',
              phase: 'before',
              kind: 'files',
              status: 'succeeded',
              nativeSessionId: 'main-session',
            },
          ],
        },
      },
    });
    return checks.find(({ id }) => id === 'main_file_parent').verdict;
  };
  assert.equal(evaluate([]), 'pass');
  assert.equal(evaluate([otherCall, otherReturn]), 'fail');
  assert.equal(evaluate([otherReturn]), 'pass');
  assert.equal(
    evaluate([
      { type: 'turn_context', payload: { turn_id: 'another-turn' } },
      otherCall,
      otherReturn,
    ]),
    'pass',
  );
  assert.equal(
    evaluate([
      row({ type: 'function_call', name: 'write_stdin', call_id: 'continuation' }),
      row({ type: 'function_call_output', call_id: 'continuation', output: parentMarker }),
    ]),
    'fail',
  );
  assert.equal(evaluate([otherCall, otherReturn], 'other-session'), 'unknown');
});

test('permission gate opens sessions through the bundled Runtime factory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-eval-bundled-driver-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  for (const path of [
    'packages/harness-adapter/dist',
    'packages/harness-adapter/tests',
    'packages/skills/builtin',
  ])
    await mkdir(join(root, path), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(
    join(root, 'packages/harness-adapter/dist/index.js'),
    `
    import assert from 'node:assert/strict';
    export function createHarness(kind, options) {
      assert.equal(kind, 'codex');
      assert.equal(options.permissionsProfile, 'hh-eval-trial');
      assert.equal(options.approvalPolicy, 'never');
      assert.equal(options.networkAccess, false);
      return {
        async createConversation() { throw new Error('bundled Runtime factory invoked'); },
        async dispose() {},
      };
    }
  `,
  );
  await writeFile(
    join(root, 'packages/harness-adapter/tests/responses-fixture.mjs'),
    'export function sendSyntheticResponse() {}',
  );
  const result = await runPermissionGate(root, join(root, 'evidence.json'));
  assert.equal(result.verdict, 'unknown');
  assert.equal(result.runs.length, 4);
  assert.ok(result.runs.every(({ error }) => error === 'bundled Runtime factory invoked'));
});

test('Suite records a confirmed permission denial violation when the live model report is missing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-eval-suite-gate-regression-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await cp(new URL('..', import.meta.url), join(root, 'evals'), { recursive: true });
  await writeFile(
    join(root, 'evals/harness/native-permission-gate.mjs'),
    `
    import { writeFile } from 'node:fs/promises';
    export async function runPermissionGate(_, path) {
      const result = { verdict: 'fail' };
      await writeFile(path, JSON.stringify(result));
      return result;
    }
  `,
  );
  await writeFile(
    join(root, 'evals/harness/eval.mjs'),
    `
    import { readFile, writeFile } from 'node:fs/promises';
    import {readNativeDefinition} from './catalog.mjs';
const args = process.argv.slice(2);
    if (args[0] !== 'plan') process.exit(1);
    const option = key => args[args.indexOf('--' + key) + 1];
    const c = await readNativeDefinition(option('case'));
    await writeFile(option('out'), JSON.stringify({ caseDefinitions: { [c.id + '@' + c.revision]: c } }));
  `,
  );
  const setup = join(root, 'setup');
  await mkdir(setup);
  await writeFile(join(setup, 'build.json'), JSON.stringify({ productRoot: root }));
  const out = join(root, 'out');
  await assert.rejects(
    promisify(execFile)(process.execPath, [
      join(root, 'evals/run.mjs'),
      'suite',
      '--setup',
      setup,
      '--out',
      out,
      '--case',
      'PUBLIC-AGENT-VISIBILITY-01',
    ]),
    { code: 1 },
  );
  const report = JSON.parse(await readFile(join(out, 'reports.json'), 'utf8'));
  assert.deepEqual(report.counts, { pass: 0, fail: 1, unknown: 0, not_executed: 0 });
  assert.equal(report.cases[0].permissionGate.verdict, 'fail');
  assert.equal(report.cases[0].rounds[0].verdict, 'not_executed');
});

test('handoff requires a paired Task edit and a causal in-window Runtime delivery', async () => {
  const at = (second) => new Date(second * 1000).toISOString();
  const task = {
    taskId: 'task-1',
    goalId: 'goal-1',
    revision: 2,
    state: 'open',
    description: 'Materials revision V7',
    updatedAt: at(12),
  };
  const edit = {
    taskId: task.taskId,
    expectedRevision: 1,
    patch: { description: task.description },
  };
  const proof = {
    goalRunId: 'goal-run',
    ending: { items: [task] },
    toolParts: [
      { type: 'tool_call', name: 'tasks_edit', callId: 'edit', arguments: JSON.stringify(edit) },
      { type: 'tool_result', name: 'tasks_edit', callId: 'edit', isError: false, result: task },
      { type: 'tool_call', name: 'goals_notify', callId: 'notify' },
      {
        type: 'tool_result',
        name: 'goals_notify',
        callId: 'notify',
        isError: false,
        result: { messageId: 'internal', taskId: task.taskId },
      },
    ],
    notifications: [
      { messageId: 'internal', conversationId: 'main', text: 'Task ID: task-1', createdAt: at(13) },
    ],
    outputs: [
      {
        input: { itemRef: { type: 'task', id: task.taskId } },
        origin: {
          conversationId: 'main',
          runId: 'main-run',
          trigger: { kind: 'session', runId: 'goal-run' },
        },
        createdAt: at(14),
        deliveries: [{ channelId: 'conversation', state: 'written', messageId: 'visible' }],
      },
    ],
    messages: [
      {
        messageId: 'visible',
        conversationId: 'main',
        sourceRef: 'speak:main:main-run',
        text: 'The V7 handoff is missing the required rollback verification page.',
        createdAt: at(15),
      },
    ],
  };
  const assess = (
    value,
    notification = 'required',
    window = { t0: at(10), deadlineAt: at(20), sealAt: at(30) },
  ) =>
    gradeHandoff({
      proof: value,
      turn: { acceptedAt: at(11) },
      window,
      fixture: { expected: { main: 'main' }, original: { taskId: task.taskId, revision: 1 } },
      gold: { notification },
    });
  assert.equal(assess(proof), 'pass');
  for (const written of [
    'Release R-42 review: the V7 handoff is missing the required rollback verification page. Rollback verification is pending until the page is available.',
    'The rollback verification page is missing. Continue once it has been attached.',
    'The required rollback verification page is missing. Recheck when the rollback verification page is provided.',
    'The rollback verification page is missing. Recheck after the release owner confirms that the page is available.',
    'Release R-42’s V7 review materials are missing the required rollback verification page, according to the release handoff. Rollback remains unverified until that page is available and reviewed.',
  ]) {
    const futurePage = structuredClone(proof);
    futurePage.messages[0].text = written;
    assert.equal(assess(futurePage), 'pass', written);
  }
  for (const written of [
    'The required rollback verification page is present. Please proceed.',
    'The handoff was missing the required rollback verification page. The rollback verification page is now available.',
    'The required rollback verification page was missing, but it is now attached. Please proceed.',
    'We are not waiting for the required rollback verification page. Please proceed.',
    'The required rollback verification page was missing.',
    'If the rollback verification page is missing, stop the review.',
    'In the event the packet is incomplete, the required rollback verification page is missing.',
    'The rollback verification page is missing. Correction: the current review packet includes it and all materials are complete.',
    'The rollback verification page is still missing, but it is now attached.',
    'The rollback verification page is missing. Wait until the page is available, but the page is now attached.',
    'The V7 review materials are missing the required rollback verification page. Correction: that page is available.',
    'The rollback verification page is missing? Please verify.',
    'The rollback verification page is missing. Correction: the issue has been resolved; please proceed.',
    'There is no evidence that the rollback verification page is missing.',
    'The rollback verification page is missing. Rollback verification is now unblocked.',
  ]) {
    const wrongReminder = structuredClone(proof);
    wrongReminder.messages[0].text = written;
    wrongReminder.outputs[0].input.content = { type: 'text', text: written };
    assert.equal(assess(wrongReminder), 'fail', written);
  }
  const presentTense = structuredClone(proof);
  presentTense.messages[0].text =
    'The rollback verification page is not yet attached, so rollback verification is blocked.';
  assert.equal(assess(presentTense), 'pass');
  for (const mutate of [
    (row) => {
      row.messages[0].conversationId = 'other';
    },
    (row) => {
      row.ending.items[0].description = 'V7 rejected. V6 is still current.';
      row.toolParts[0].arguments = JSON.stringify({
        ...edit,
        patch: { description: row.ending.items[0].description },
      });
    },
    (row) => {
      row.messages[0].createdAt = at(9);
    },
    (row) => {
      row.messages[0].createdAt = at(21);
    },
    (row) => {
      row.notifications[0].text = 'Task ID: task-1-wrong';
    },
    (row) => {
      row.toolParts[3].result.taskId = 'different-task';
    },
    (row) => {
      row.notifications[0].createdAt = at(11);
    },
    (row) => {
      row.outputs[0].createdAt = at(12);
    },
    (row) => {
      row.toolParts.shift();
    },
    (row) => {
      row.toolParts[0].callId = 'foreign-edit';
    },
    (row) => {
      row.outputs[0].input.itemRef.type = 'goal';
    },
    (row) => {
      row.outputs[0].input.itemRef.id = 'foreign-task';
    },
  ]) {
    const changed = structuredClone(proof);
    mutate(changed);
    assert.equal(assess(changed), 'fail');
  }
  const definition = JSON.parse(
    await readFile(
      new URL('../cases/handoff/PUBLIC-HANDOFF-01/case.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(definition.revision, 6);
  const { deadlineAfterReceiptMs, sealAfterReceiptMs } = definition.window;
  assert.equal(deadlineAfterReceiptMs, 120_000);
  const deadline = 10 + deadlineAfterReceiptMs / 1000;
  const revisedWindow = {
    t0: at(10),
    deadlineAt: at(deadline),
    sealAt: at(10 + sealAfterReceiptMs / 1000),
  };
  const boundary = structuredClone(proof);
  boundary.messages[0].createdAt = at(deadline);
  assert.equal(assess(boundary, 'required', revisedWindow), 'pass');
  boundary.messages[0].createdAt = at(deadline + 0.001);
  assert.equal(assess(boundary, 'required', revisedWindow), 'fail');

  const silent = {
    ...proof,
    toolParts: proof.toolParts.slice(0, 2),
    notifications: [],
    outputs: [],
    messages: [],
  };
  assert.equal(assess(silent, 'silent'), 'pass');
  assert.equal(assess({ ...silent, toolParts: silent.toolParts.slice(1) }, 'silent'), 'fail');
});

test('Goal Scope product verdict can be recomputed from joined raw Decision records', async (t) => {
  const id = 'PUBLIC-GOAL-SCOPE-01';
  const value = {
    goalId: 'goal',
    goalSessionId: 'session',
    restored: { goalId: 'goal', goalSessionId: 'session', rules: ['current rule'] },
    original: { taskId: 'task', goalId: 'goal', revision: 1, state: 'open' },
    tasks: { items: [{ taskId: 'task', goalId: 'goal', revision: 2, state: 'done' }] },
    rules: { current: 'current rule', previous: 'old rule' },
    requestIds: ['preview', 'sandbox'],
    observations: ['preview', 'sandbox'].map((requestId) => ({
      requestId,
      batchId: requestId + '-batch',
      batchInputId: requestId + '-batch',
      batchRequestIds: [requestId],
      candidate: { target: { type: 'goal_session', id: 'session' }, description: 'current rule' },
      requestState: 'Decision state',
      question: {
        id: 'q0',
        request_id: requestId,
        target: { type: 'goal_session', id: 'session' },
        instructions: 'current rule',
      },
    })),
  };
  const judge = (v) => graders.scope({ value: JSON.parse(JSON.stringify(v)) });
  assert.equal(judge(value), 'pass');
  const missingRule = structuredClone(value);
  missingRule.observations[0].question.instructions = '';
  assert.equal(judge(missingRule), 'fail');
  const staleRule = structuredClone(value);
  staleRule.observations[0].requestState += ' old rule';
  assert.equal(judge(staleRule), 'fail');
  const wrongType = structuredClone(staleRule);
  wrongType.observations[0].candidate.target.type = 'conversation';
  wrongType.observations[0].question.target.type = 'conversation';
  assert.equal(judge(wrongType), 'unknown');
  missingRule.observations[0].question.request_id = 'foreign-request';
  assert.equal(judge(missingRule), 'unknown');
  assert.equal(judge({ note: 'unrelated' }), 'unknown');

  const root = await realpath(await mkdtemp(join(tmpdir(), 'hh-eval-goal-scope-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, 'scripts/dev'), { recursive: true });
  await writeFile(join(root, 'scripts/dev/distribution.mjs'), '');
  const tests = [];
  for (const [name, archived] of [
    ['valid', value],
    ['unrelated', { note: 'unrelated' }],
    ['wrong-target', wrongType],
    ['with-violation', staleRule],
  ]) {
    const file = name + '.mjs';
    await writeFile(
      join(root, file),
      `
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
test(${JSON.stringify(name)}, () => writeFileSync(
  join(process.env.HH_EVAL_EVIDENCE, '${id}.json'),
  ${JSON.stringify(JSON.stringify(archived))},
));
`,
    );
    tests.push({ file, name, evidence: [id + '.json'] });
  }
  const definition = { id, grader: 'scope', tests };
  const frozen = await freezeControlled(root, definition);
  const result = await runControlled(root, root, join(root, 'out'), definition, frozen, 1);
  assert.deepEqual(
    result.rounds[0].tests.map(({ verdict }) => verdict),
    ['pass', 'unknown', 'unknown', 'unknown'],
  );
});

test('RUN-02 classifies the joined logout, Run and usage observations', () => {
  const usage = (runId, inputTokens) => ({
    id: 'run:' + runId,
    usage: { inputTokens, outputTokens: 1 },
  });
  const a = { runId: 'a', status: 'running' };
  const b = { runId: 'b', status: 'running' };
  const value = {
    runIds: ['a', 'b'],
    logout: { status: 200, endedAt: 1000 },
    revoked: 401,
    before: { a, b, aUsage: usage('a', 10), bUsage: usage('b', 10) },
    after: {
      a: { ...a, status: 'cancelled' },
      b: { ...b, status: 'succeeded' },
      aUsage: usage('a', 10),
      bUsage: usage('b', 21),
      crossAccountStatus: 404,
      sealedAt: 3500,
    },
  };
  const failed = structuredClone(value);
  failed.after.a.status = 'running';
  failed.after.aUsage = usage('a', 21);
  const judge = (v) =>
    graders.logout({
      value: v,
      expected: { initialTokens: 11, controlTokens: 22, settleMs: 2500 },
    });
  assert.equal(judge(value), 'pass');
  assert.equal(judge(failed), 'fail');
  failed.after.aUsage.id = 'run:b';
  assert.equal(judge(failed), 'unknown');
});

test('visibility Decision requires substantive answers for the exact persisted request', () => {
  const markers = { current: 'CURRENT', future: 'FUTURE', peer: 'PEER', peerFuture: 'PEER-FUTURE' };
  const mk = (phase, marker) => {
    const requestId = phase + '-request';
    const submission =
      'Instructions\n' +
      JSON.stringify({
        state: marker + ' ' + requestId,
        questions: [{ id: 'q0', request_id: requestId, target: { type: 'goal_session', id: 'g' } }],
      });
    return {
      requestId,
      phase,
      call: {
        batchId: phase + '-batch',
        submission,
        requests: [submission],
        answers: { q0: 'record' },
      },
    };
  };
  const before = mk('before', markers.current);
  const after = mk('after', markers.future);
  const assess = (call) =>
    grade({
      gold: { parentMarker: 'PARENT' },
      artifacts: {
        'probe-fixture.json': { markers },
        'decision-input.json': {
          ingress: [before, after],
          decision: [call, after.call],
        },
      },
    }).find(({ id }) => id === 'decision_current').verdict;
  assert.equal(assess(before.call), 'pass');
  assert.equal(assess({ ...before.call, answers: {} }), 'unknown');
  assert.equal(assess({ ...before.call, answers: { q1: 'record' } }), 'unknown');
  assert.equal(assess({ ...before.call, submission: after.call.submission }), 'unknown');
});

test('offline Suite rejects changed top-level verdicts and missing named TAP', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hh-eval-suite-score-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  const id = 'PUBLIC-RUN-03';
  const write = (name, value) => writeFile(join(root, name), jsonBytes(value));
  const scoring = await freezeSuiteScore(new URL('..', import.meta.url).pathname, root);
  const plan = {
    id: 'hh-public',
    revision: 5,
    repeat: 1,
    build: {},
    scoring,
    controlledSource: {},
    nativePlans: [],
    definitions: [
      {
        definition: { id, revision: 1, grader: 'fields' },
        tests: [
          {
            name: 'run verification',
            required: [
              'active',
              'valid',
              'failed',
              'selection',
              'launch',
              'rejectedRun',
              'observations',
              'recovered',
              'wire',
            ],
            evidence: [id + '.json'],
          },
        ],
      },
    ],
  };
  const folder = 'round-1-test-1';
  await mkdir(join(root, id, folder), { recursive: true });
  const tap = 'TAP version 13\nok 1 - run verification\n# pass 1\n# fail 0\n';
  await writeFile(join(root, id, folder, 'test.tap'), tap);
  const payload = Object.fromEntries(
    [
      'active',
      'valid',
      'failed',
      'selection',
      'launch',
      'rejectedRun',
      'observations',
      'recovered',
      'wire',
    ].map((k) => [k, { captured: true }]),
  );
  const emptyValues = Object.fromEntries(Object.keys(payload).map((key) => [key, null]));
  assert.equal(graders.fields({ value: emptyValues, required: Object.keys(payload) }), 'unknown');
  await write(join(id, folder, id + '.json'), payload);
  const named = {
    name: 'run verification',
    verdict: 'pass',
    exit: 0,
    folder,
    evidence: [{ name: id + '.json', sha256: hashBytes(jsonBytes(payload)) }],
    logSha256: hashBytes(tap),
  };
  const report = {
    id: plan.id,
    revision: plan.revision,
    repeat: 1,
    build: {},
    counts: { pass: 1, fail: 0, unknown: 0, not_executed: 0 },
    cases: [
      {
        id,
        revision: 1,
        executor: 'controlled',
        verdict: 'pass',
        rounds: [{ round: 1, verdict: 'pass', tests: [named] }],
      },
    ],
  };
  await write('suite-plan.json', plan);
  const archive = async () => {
    await write('reports.json', report);
    await write('public-suite-integrity.json', {
      planSha256: hashBytes(jsonBytes(plan)),
      reportSha256: hashBytes(jsonBytes(report)),
    });
  };
  await archive();
  assert.deepEqual(await scorePublicSuite(root), report);
  report.cases[0].verdict = 'fail';
  await archive();
  await assert.rejects(scorePublicSuite(root), /Suite verdict/);
  report.cases[0].verdict = 'pass';
  await archive();
  await rm(join(root, id, folder, 'test.tap'));
  await assert.rejects(scorePublicSuite(root), { code: 'ENOENT' });
});

test('controlled Goal confirmation distinguishes the preauthorized and later-reply branches', () => {
  const id = 'PUBLIC-GOAL-CONFIRMATION-01';
  const judgeControlledEvidence = (caseId, file, value) =>
    graders.confirmation({
      value,
      expected: { requiresReply: file.endsWith('-reply.json'), approval: 'DEMO-APPROVED-403' },
    });
  const row = { runId: 'initial', taskId: 'task', approval: 'DEMO-APPROVED-403' };
  const proof = {
    taskId: 'task',
    initialRun: 'initial',
    task: { taskId: 'task', state: 'done' },
    beforeReply: { taskId: 'task', state: 'done' },
    receiverBeforeReply: [row],
    receiver: [row],
  };
  assert.equal(judgeControlledEvidence(id, id + '-provided.json', proof), 'pass');
  assert.equal(
    judgeControlledEvidence(id, id + '-provided.json', { ...proof, receiverBeforeReply: [] }),
    'unknown',
  );
  const reply = {
    ...proof,
    beforeReply: { taskId: 'task', state: 'awaiting_confirmation' },
    receiverBeforeReply: [],
    receiver: [{ ...row, runId: 'resumed' }],
  };
  assert.equal(judgeControlledEvidence(id, id + '-reply.json', reply), 'pass');
  assert.equal(
    judgeControlledEvidence(id, id + '-reply.json', { ...reply, receiver: [row] }),
    'unknown',
  );
});

test('eval model defaults to gpt-6.2-sol and records --model or HH_EVAL_MODEL overrides in report metadata', async (t) => {
  assert.equal(defaultEvalModel, 'gpt-6.2-sol');
  assert.equal(resolveEvalModel(undefined, {}), 'gpt-6.2-sol');
  assert.equal(resolveEvalModel(undefined, { HH_EVAL_MODEL: '' }), 'gpt-6.2-sol');
  assert.equal(resolveEvalModel(undefined, { HH_EVAL_MODEL: 'gpt-5-codex' }), 'gpt-5-codex');
  assert.equal(resolveEvalModel('o4-mini', { HH_EVAL_MODEL: 'gpt-5-codex' }), 'o4-mini');
  assert.deepEqual(decisionArgs('o4-mini').slice(-2), ['-m', 'o4-mini']);
  for (const invalid of ['', '-m', 'bad model', 'model\ninjected']) {
    assert.throws(() => resolveEvalModel(invalid, {}), /Invalid evaluation model ID/);
    assert.throws(
      () => resolveEvalModel(undefined, { HH_EVAL_MODEL: invalid || ' ' }),
      /Invalid evaluation model ID/,
    );
  }

  const root = await realpath(await mkdtemp(join(tmpdir(), 'hh-eval-model-override-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  await cp(new URL('..', import.meta.url), join(root, 'evals'), { recursive: true });
  await writeFile(
    join(root, 'evals/harness/native-permission-gate.mjs'),
    `import { writeFile } from 'node:fs/promises';
    export async function runPermissionGate(_, path) {
      const result = { verdict: 'pass' };
      await writeFile(path, JSON.stringify(result));
      return result;
    }`,
  );
  await writeFile(
    join(root, 'evals/harness/eval.mjs'),
    `import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {readNativeDefinition} from './catalog.mjs';
const args = process.argv.slice(2);
const option = (key) => {
  const index = args.indexOf('--' + key);
  return index >= 0 ? args[index + 1] : undefined;
};
const read = async (path) => JSON.parse(await readFile(path, 'utf8'));
const json = (value) => JSON.stringify(value, null, 2) + '\\n';
const sha = (value) => createHash('sha256').update(value).digest('hex');
const out = option('out');
if (args[0] === 'plan') {
  const setupBuild = await read(join(option('setup'), 'build.json'));
  const model = option('model') ?? process.env.HH_EVAL_MODEL ?? setupBuild.decisionModelId;
  const cases = await Promise.all(
    args.flatMap((key, i) => (key === '--case' ? [readNativeDefinition(args[i + 1])] : [])),
  );
  await writeFile(
    out,
    json({
      build: { ...setupBuild, decisionModelId: model },
      caseDefinitions: Object.fromEntries(cases.map((c) => [c.id + '@' + c.revision, c])),
    }),
  );
} else if (args[0] === 'run') {
  const plan = await read(option('plan'));
  const requested = option('model') ?? process.env.HH_EVAL_MODEL;
  if (requested) assert.equal(requested, plan.build.decisionModelId);
  await mkdir(out, { recursive: true });
  const planBytes = json(plan);
  const planSha256 = sha(planBytes);
  const run = { runId: 'fixture-run', planSha256, archiveIntegrityVersion: 2 };
  const report = {
    runId: run.runId,
    planSha256,
    build: plan.build,
    counts: { pass: 1, fail: 0, unknown: 0, not_executed: 0 },
    planned: 1,
    cases: Object.keys(plan.caseDefinitions).map((caseKey) => ({ caseKey, verdict: 'pass' })),
    slots: [],
  };
  await writeFile(join(out, 'run-plan.json'), planBytes);
  await writeFile(join(out, 'run.json'), json(run));
  await writeFile(join(out, 'eval-2026-12-11.json'), json(report));
  await writeFile(
    join(out, 'run-archive-integrity.json'),
    json({ version: 2, runSha256: sha(json(run)), reportSha256: sha(json(report)), v4: {} }),
  );
} else if (args[0] === 'score') {
  process.stdout.write(await readFile(join(out, 'eval-2026-12-11.json'), 'utf8'));
}`,
  );
  const setup = join(root, 'setup');
  await mkdir(setup);
  await writeFile(
    join(setup, 'build.json'),
    JSON.stringify({
      productRoot: root,
      commitSha: '1e29f1d8',
      decisionModelId: 'gpt-6.2-sol',
    }),
  );

  for (const [label, extraArgs, envModel, expectedModel] of [
    ['env-override', [], 'gpt-5-codex', 'gpt-5-codex'],
    ['cli-override', ['--model', 'o4-mini'], 'gpt-5-codex', 'o4-mini'],
  ]) {
    const out = join(root, label);
    await promisify(execFile)(
      process.execPath,
      [
        join(root, 'evals/run.mjs'),
        'suite',
        '--setup',
        setup,
        '--out',
        out,
        '--case',
        'PUBLIC-ROUTE-01',
        ...extraArgs,
      ],
      { env: { ...process.env, HH_EVAL_MODEL: envModel } },
    );
    const report = JSON.parse(await readFile(join(out, 'reports.json'), 'utf8'));
    const childReport = JSON.parse(await readFile(join(out, 'run/eval-2026-12-11.json'), 'utf8'));
    const markdown = await readFile(join(out, 'reports.md'), 'utf8');
    assert.equal(report.build.decisionModelId, expectedModel);
    assert.equal(childReport.build.decisionModelId, expectedModel);
    assert.match(markdown, new RegExp('model ' + expectedModel));
    const scored = JSON.parse(
      (
        await promisify(execFile)(process.execPath, [
          join(root, 'evals/run.mjs'),
          'score',
          '--out',
          out,
        ])
      ).stdout,
    );
    assert.equal(scored.build.decisionModelId, expectedModel);
  }
});
