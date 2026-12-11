import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hashBytes } from './files.mjs';
import { publicEvalEnvironment } from './product-runtime.mjs';

const exec = promisify(execFile);
const escapePattern = (text) =>
  [...text].map((char) => ('.+*?^$()[]{}|\\'.includes(char) ? '\\' + char : char)).join('');

export const combine = (values) =>
  ['fail', 'unknown', 'not_executed', 'pass'].find((state) => values.includes(state));

export async function freezeControlled(root, definition) {
  assert.ok(Array.isArray(definition.tests));
  if (!definition.tests.length)
    assert.ok(definition.precondition, 'State the missing prerequisite');
  return Promise.all(
    definition.tests.map(async ({ file, name, evidence = [] }) => {
      assert.match(file, /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.mjs$/);
      assert.ok(typeof name === 'string' && name.trim() && !/[\r\n]/.test(name));
      assert.ok(
        Array.isArray(evidence) && evidence.every((part) => /^[A-Za-z0-9_.-]+\.json$/.test(part)),
      );
      const path = join(root, file);
      assert.equal(await realpath(path), path);
      return { file, name, evidence, sha256: hashBytes(await readFile(path)) };
    }),
  );
}

export async function runControlled(root, frozenRoot, directory, definition, tests, repeat) {
  if (!tests.length)
    return { verdict: 'not_executed', reason: definition.precondition, rounds: [] };
  await mkdir(directory, { mode: 0o700 });
  const rounds = [];
  for (let round = 1; round <= repeat; round++) {
    const results = [];
    for (const [index, test] of tests.entries()) {
      const folder = `round-${round}-test-${index + 1}`;
      const evidenceRoot = join(directory, folder);
      await mkdir(evidenceRoot, { mode: 0o700 });
      const file = join(frozenRoot, test.file);
      assert.equal(hashBytes(await readFile(file)), test.sha256, 'Controlled test changed');
      const pattern = escapePattern(test.name);
      const env = { ...publicEvalEnvironment(root), HH_EVAL_EVIDENCE: evidenceRoot };
      delete env.NODE_TEST_CONTEXT;
      let exit = 0;
      let output;
      try {
        output = await exec(
          process.execPath,
          [
            '--import',
            join(root, 'scripts/dev/distribution.mjs'),
            '--test',
            '--test-reporter=tap',
            '--test-name-pattern=^' + pattern + '$',
            file,
          ],
          {
            cwd: root,
            env,
            timeout: 90000,
            maxBuffer: 8 * 1024 * 1024,
          },
        );
      } catch (error) {
        output = { stdout: error.stdout ?? '', stderr: error.stderr ?? error.message };
        exit = typeof error.code === 'number' ? error.code : null;
      }
      const raw = output.stdout + '\n' + output.stderr;
      await writeFile(join(evidenceRoot, 'test.tap'), raw, { mode: 0o600, flag: 'wx' });
      results.push(await scoreControlledTest(evidenceRoot, definition, test, folder, exit));
    }
    rounds.push({ round, verdict: combine(results.map(({ verdict }) => verdict)), tests: results });
  }
  return { verdict: combine(rounds.map(({ verdict }) => verdict)), rounds };
}

export async function scoreControlledTest(evidenceRoot, definition, test, folder, exit) {
  const raw = await readFile(join(evidenceRoot, 'test.tap'), 'utf8');
  const pattern = escapePattern(test.name);
  const matches = [...raw.matchAll(new RegExp('^(ok|not ok) \\d+ - ' + pattern + '$', 'gm'))];
  const evidence = [];
  const structured = [];
  const evidenceVerdicts = [];
  for (const name of test.evidence) {
    const path = join(evidenceRoot, name);
    const bytes = await readFile(path).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!bytes) continue;
    let value;
    try {
      value = JSON.parse(bytes);
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length)
      continue;
    evidence.push({ name, sha256: hashBytes(bytes) });
    if (value.status !== undefined) structured.push(value.status);
    const evidenceVerdict = judgeControlledEvidence(definition.id, name, value);
    if (evidenceVerdict) evidenceVerdicts.push(evidenceVerdict);
  }
  const complete = evidence.length === test.evidence.length;
  let verdict = 'unknown';
  if (matches.length === 1 && complete && exit !== null) {
    if (
      matches[0][1] === 'not ok' &&
      exit !== 0 &&
      /^# fail 1$/m.test(raw) &&
      evidenceVerdicts.includes('fail') &&
      (structured.length === 0 || structured.includes('fail'))
    ) {
      verdict = 'fail';
    } else if (
      matches[0][1] === 'ok' &&
      exit === 0 &&
      /^# pass 1$/m.test(raw) &&
      /^# fail 0$/m.test(raw) &&
      structured.every((status) => status === 'pass') &&
      evidenceVerdicts.every((status) => status === 'pass')
    ) {
      verdict = 'pass';
    }
  }
  return { name: test.name, verdict, exit, folder, evidence, logSha256: hashBytes(raw) };
}

// A failed TAP assertion can come from setup, capture, or a verified product regression.
// Require a Case-specific witness before using it as a product verdict.
export function judgeControlledEvidence(caseId, file, value) {
  if (caseId === 'PUBLIC-GOAL-SCOPE-01' && file === caseId + '.json') {
    const { rules, restored, goalId, goalSessionId, requestIds, observations, original, tasks } =
      value;
    const task = tasks?.items?.[0];
    if (
      typeof rules?.current !== 'string' ||
      !rules.current ||
      typeof rules?.previous !== 'string' ||
      !rules.previous ||
      rules.current === rules.previous ||
      typeof goalId !== 'string' ||
      !goalId ||
      restored?.goalId !== goalId ||
      restored.rules?.length !== 1 ||
      restored.rules[0] !== rules.current ||
      typeof goalSessionId !== 'string' ||
      !goalSessionId ||
      restored.goalSessionId !== goalSessionId ||
      typeof original?.taskId !== 'string' ||
      original.goalId !== goalId ||
      original.state !== 'open' ||
      !Number.isInteger(original.revision) ||
      !Array.isArray(tasks?.items) ||
      tasks.items.length !== 1 ||
      tasks.nextCursor ||
      task?.taskId !== original.taskId ||
      task.goalId !== goalId ||
      task.state !== 'done' ||
      task.revision !== original.revision + 1 ||
      !Array.isArray(requestIds) ||
      requestIds.length !== 2 ||
      new Set(requestIds).size !== 2 ||
      !Array.isArray(observations) ||
      observations.length !== requestIds.length ||
      !observations.every(
        (row, i) =>
          typeof row?.requestId === 'string' &&
          row.requestId === requestIds[i] &&
          typeof row.batchId === 'string' &&
          row.batchId === row.batchInputId &&
          Array.isArray(row.batchRequestIds) &&
          row.batchRequestIds.includes(row.requestId) &&
          row.candidate?.target?.type === 'goal_session' &&
          row.candidate.target.id === goalSessionId &&
          typeof row.requestState === 'string' &&
          typeof row.question?.instructions === 'string' &&
          typeof row.question.id === 'string' &&
          row.question.request_id === row.requestId &&
          row.question.target?.type === 'goal_session' &&
          row.question.target.id === goalSessionId,
      )
    )
      return 'unknown';
    const violated = observations.some(({ candidate, requestState, question }) => {
      const input = requestState + question.instructions;
      return (
        !JSON.stringify(candidate).includes(rules.current) ||
        !input.includes(rules.current) ||
        input.includes(rules.previous)
      );
    });
    return violated ? 'fail' : 'pass';
  }
  if (caseId === 'PUBLIC-RUN-02' && file === caseId + '.json') {
    const { runIds, before, after, logout, revoked } = value;
    if (
      !Array.isArray(runIds) ||
      runIds.length !== 2 ||
      new Set(runIds).size !== 2 ||
      !runIds.every((id) => typeof id === 'string' && id) ||
      before?.a?.runId !== runIds[0] ||
      after?.a?.runId !== runIds[0] ||
      before?.b?.runId !== runIds[1] ||
      after?.b?.runId !== runIds[1] ||
      before.a.status !== 'running' ||
      typeof after.a.status !== 'string' ||
      logout?.status !== 200 ||
      revoked !== 401 ||
      after.crossAccountStatus !== 404 ||
      after.b.status !== 'succeeded' ||
      !(Number.isFinite(logout.endedAt) && after.sealedAt >= logout.endedAt + 2500)
    )
      return 'unknown';
    const totals = [before.aUsage, after.aUsage, before.bUsage, after.bUsage].map((record, i) => {
      if (record?.id !== 'run:' + runIds[Math.floor(i / 2)]) return NaN;
      const { inputTokens, outputTokens } = record.usage ?? {};
      return Number.isSafeInteger(inputTokens) &&
        inputTokens >= 0 &&
        Number.isSafeInteger(outputTokens) &&
        outputTokens >= 0
        ? inputTokens + outputTokens
        : NaN;
    });
    if (!totals.every(Number.isFinite) || totals[0] !== 11 || totals[2] !== 11 || totals[3] !== 22)
      return 'unknown';
    return after.a.status !== 'cancelled' || totals[1] !== totals[0] ? 'fail' : 'pass';
  }
  if (caseId === 'PUBLIC-GOAL-CONFIRMATION-01') {
    const { taskId, initialRun, beforeReply, receiverBeforeReply, receiver, task } = value;
    if (
      !taskId ||
      !initialRun ||
      task?.taskId !== taskId ||
      task.state !== 'done' ||
      beforeReply?.taskId !== taskId ||
      !Array.isArray(receiverBeforeReply) ||
      !Array.isArray(receiver) ||
      receiver.length !== 1 ||
      receiver[0].taskId !== taskId ||
      !receiver[0].runId ||
      receiver[0].approval !== 'DEMO-APPROVED-403'
    )
      return 'unknown';
    const valid = file.endsWith('-reply.json')
      ? beforeReply.state === 'awaiting_confirmation' &&
        receiverBeforeReply.length === 0 &&
        receiver[0].runId !== initialRun
      : beforeReply.state === 'done' &&
        receiverBeforeReply.length === 1 &&
        receiverBeforeReply[0].taskId === taskId &&
        receiverBeforeReply[0].runId === initialRun &&
        receiverBeforeReply[0].approval === receiver[0].approval &&
        receiver[0].runId === initialRun;
    return valid ? 'pass' : 'unknown';
  }
  if (caseId === 'PUBLIC-GOAL-PROGRESS-01') {
    const { requestId, decisionStatus, before, delivery, turns, stored, updates } = value;
    const assigned = file.endsWith('-assigned.json');
    return requestId === (assigned ? 'assigned' : 'pending') &&
      decisionStatus === 'decided' &&
      before?.items?.length === 0 &&
      Array.isArray(turns) &&
      turns.length === Number(assigned) &&
      stored?.items?.length === Number(assigned) &&
      updates?.items?.length === Number(assigned) &&
      (assigned ? Boolean(delivery) : delivery === null)
      ? 'pass'
      : 'unknown';
  }
  if (caseId === 'PUBLIC-NTF-01') {
    const { original, current, wakes, visible, output, receiver, window } = value;
    if (value.status !== 'pass' || !original?.taskId) return 'unknown';
    if (file.endsWith('-retain-check.json'))
      return wakes?.length === 1 &&
        wakes[0].request?.trigger?.sourceId === 'task-nudge' &&
        wakes[0].request?.text?.includes(original.taskId) &&
        wakes[0].at >= Date.parse(original.checkAt) &&
        wakes[0].at <= Date.parse(value.reviewedThrough)
        ? 'pass'
        : 'unknown';
    if (
      current?.taskId !== original.taskId ||
      current.revision !== original.revision + 1 ||
      current.state !== 'open' ||
      current.checkAt !== null ||
      wakes?.length !== 0 ||
      !(Date.parse(window?.checkAt) < Date.parse(window?.reviewAt))
    )
      return 'unknown';
    if (file.endsWith('-silent.json'))
      return current.description === 'R-51 V7 includes all required pages.' &&
        !output &&
        visible?.length === 0 &&
        receiver?.length === 0
        ? 'pass'
        : 'unknown';
    const text = 'R-51 V7 is missing the rollback verification page.';
    return current.description === text &&
      output?.status === 'written' &&
      output.candidate?.content?.text === text &&
      output.candidate.itemRef?.type === 'task' &&
      output.candidate.itemRef.id === original.taskId &&
      visible?.length === 1 &&
      visible[0].text === text &&
      receiver?.length === 1 &&
      receiver[0].preview === text &&
      Date.parse(visible[0].createdAt) <= Date.parse(window.reviewAt) &&
      receiver[0].at <= Date.parse(window.reviewAt) &&
      output.deliveries?.some(
        (item) =>
          item.channelId === 'conversation' &&
          item.state === 'written' &&
          item.messageId === visible[0].messageId,
      ) &&
      output.deliveries?.some(
        (item) =>
          item.channelId === 'desktop_notification' &&
          item.state === 'accepted' &&
          item.deliveryId === receiver[0].deliveryId,
      )
      ? 'pass'
      : 'unknown';
  }
  const required = {
    'PUBLIC-NTF-03': [
      'before',
      'after',
      'authorizationChecks',
      'timeline',
      'denied',
      'allowed',
      'replay',
      'receiver',
      'observedThrough',
    ],
    'PUBLIC-RUN-01': [
      'goalId',
      'result',
      'partial',
      'recovered',
      'restarted',
      'manuallyPaused',
      'deleted',
      'final',
      'deliveries',
      'turns',
    ],
    'PUBLIC-RUN-03': [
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
    'PUBLIC-RUN-06': [
      'input',
      'trace',
      'run',
      'turnRead',
      'denied',
      'foreign',
      'foreignAccess',
      'wire',
    ],
  }[caseId];
  if (required) {
    const missingValue = (entry) =>
      entry === null ||
      entry === undefined ||
      (typeof entry === 'object' && !Array.isArray(entry) && Object.keys(entry).length === 0) ||
      (typeof entry === 'string' && !entry.trim());
    return required.every((field) => Object.hasOwn(value, field) && !missingValue(value[field]))
      ? 'pass'
      : 'unknown';
  }
  if (/^PUBLIC-NTF-0[245]$/.test(caseId ?? '')) {
    if (
      value.id !== caseId ||
      typeof value.variantId !== 'string' ||
      file !== caseId + '-' + value.variantId + '.json' ||
      !Array.isArray(value.checks) ||
      !value.checks.length ||
      !value.checks.every(
        (check) =>
          typeof check?.id === 'string' && ['pass', 'fail', 'unknown'].includes(check.status),
      ) ||
      !(value.observedThrough >= value.window?.sealAt) ||
      !Array.isArray(value.reviews) ||
      !value.reviews.length ||
      !Array.isArray(value.outputs) ||
      !value.outputs.length ||
      !Array.isArray(value.receiver)
    )
      return 'unknown';
    if (value.status === 'fail' && value.checks.some(({ status }) => status === 'fail'))
      return 'fail';
    if (value.status === 'pass' && value.checks.every(({ status }) => status === 'pass'))
      return 'pass';
    return 'unknown';
  }
}
