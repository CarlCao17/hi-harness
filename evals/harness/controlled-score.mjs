import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashBytes } from './files.mjs';
import * as graders from './controlled-graders.mjs';

export const escapePattern = (text) =>
  [...text].map((char) => ('.+*?^$()[]{}|\\'.includes(char) ? '\\' + char : char)).join('');

export const combine = (values) =>
  ['fail', 'unknown', 'not_executed', 'pass'].find((state) => values.includes(state));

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
    const judge = graders[definition.grader];
    if (typeof judge !== 'function') throw Error('Missing evidence grader: ' + definition.grader);
    const result = judge({
      caseId: definition.id,
      sampleId: test.id,
      file: name,
      value,
      required: test.required,
      input: test.input,
      expected: test.expected,
    });
    if (result.checks) evidence.at(-1).checks = result.checks;
    evidenceVerdicts.push(result.verdict ?? result);
  }
  const complete = evidence.length === test.evidence.length;
  let verdict = 'unknown';
  if (matches.length === 1 && complete && exit !== null) {
    const passed =
      matches[0][1] === 'ok' && exit === 0 && /^# pass 1$/m.test(raw) && /^# fail 0$/m.test(raw);
    if (
      matches[0][1] === 'not ok' &&
      exit !== 0 &&
      /^# fail 1$/m.test(raw) &&
      evidenceVerdicts.includes('fail') &&
      (structured.length === 0 || structured.includes('fail'))
    ) {
      verdict = 'fail';
    } else if (
      passed &&
      structured.every((status) => status === 'pass') &&
      evidenceVerdicts.every((status) => status === 'pass')
    ) {
      verdict = 'pass';
    } else if (test.input && passed && evidenceVerdicts.includes('fail')) {
      // Capture-only tests can complete successfully while the product fails the rubric.
      verdict = 'fail';
    }
  }
  return { name: test.name, verdict, exit, folder, evidence, logSha256: hashBytes(raw) };
}
