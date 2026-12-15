import assert from 'node:assert/strict';
import * as graders from './controlled-graders.mjs';

export function validateControlledSample(
  grader,
  id,
  { id: sample, input, evidence, required, expected },
) {
  assert.equal(typeof graders[grader], 'function', 'Unknown controlled grader');
  const valid = (key) => typeof key === 'string' && /^[A-Za-z0-9_-]+$/.test(key);
  if (grader === 'fields' || grader === 'runIdentity')
    assert.ok(
      Array.isArray(required) && required.length && required.every(valid),
      'Missing required fields',
    );
  if (grader === 'notification') {
    assert.ok(
      input?.source && input.candidate && input.review && !('gold' in input),
      'Invalid notification input',
    );
    assert.ok(
      input.window?.deadlineMs > 0 && input.window.sealMs >= input.window.deadlineMs,
      'Invalid notification window',
    );
    assert.deepEqual(evidence, [id + '-' + sample + '.json']);
    assert.ok(
      expected?.status && Number.isInteger(expected.main) && Number.isInteger(expected.desktop),
      'Invalid notification GT',
    );
    if (input.taskTitle) assert.ok(expected.taskState);
    if (input.repeat) assert.ok(expected.timeFact);
  }
  if (grader === 'handoff')
    assert.ok(
      evidence.every((file) => ['retain', 'silent', 'notify'].includes(expected?.[file]?.action)),
    );
  if (grader === 'progress')
    assert.ok(expected?.requestId && typeof expected.assigned === 'boolean');
  if (grader === 'confirmation')
    assert.ok(expected?.approval && typeof expected.requiresReply === 'boolean');
  if (grader === 'logout')
    assert.ok(
      [expected?.initialTokens, expected?.controlTokens, expected?.settleMs].every(
        Number.isSafeInteger,
      ),
    );
}
