import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { verifyIndependentIntegrity } from './suite-integrity.mjs';
import { hashBytes, jsonBytes, readJson, writeText } from './files.mjs';
const exec = promisify(execFile);
const cli = fileURLToPath(new URL('./eval.mjs', import.meta.url));
async function executeV4(folder, args, log, preserveVerdicts = false) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [cli, ...args], {
      maxBuffer: 20 * 1024 * 1024,
    });
    await writeText(join(folder, log), stdout + '\n' + stderr);
    return 0;
  } catch (error) {
    await writeText(
      join(folder, log),
      (error.stdout ?? '') + '\n' + (error.stderr ?? error.message),
    );
    if (preserveVerdicts && error.code === 1) return 1;
    throw error;
  }
}
export async function planV4(items, setup, folder, parallel, repeat, modelOverride) {
  const path = join(folder, 'plan.json');
  await executeV4(
    folder,
    [
      'plan',
      '--setup',
      setup,
      '--out',
      path,
      '--parallel',
      String(parallel),
      '--repeat',
      String(repeat),
      ...(modelOverride === undefined ? [] : ['--model', modelOverride]),
      ...items.flatMap(({ path }) => ['--case', path]),
    ],
    'plan.log',
  );
  const plan = await readJson(path);
  for (const { id, revision, definition } of items) {
    const { requiredChecks, ...actual } = plan.caseDefinitions[id + '@' + revision];
    assert.deepEqual(
      actual,
      definition,
      'Native definition differs from the frozen Suite selection',
    );
  }
  return { path, sha256: hashBytes(jsonBytes(plan)) };
}
export async function runV4(items, setup, folder, frozen, modelOverride) {
  const run = join(folder, 'run');
  const exit = await executeV4(
    folder,
    [
      'run',
      '--setup',
      setup,
      '--plan',
      frozen.path,
      '--out',
      run,
      ...(modelOverride === undefined ? [] : ['--model', modelOverride]),
    ],
    'run.log',
    true,
  );
  const [file, ...extra] = (await readdir(run)).filter((name) =>
    /^eval-\d{4}-\d{2}-\d{2}\.json$/.test(name),
  );
  assert.ok(file && !extra.length, 'Expected one original public report');
  const path = join(run, file);
  const report = await readJson(path);
  const plan = await readJson(join(run, 'run-plan.json'));
  const metadata = await readJson(join(run, 'run.json'));
  assert.equal(
    hashBytes(jsonBytes(plan)),
    frozen.sha256,
    'Native Run differs from the frozen Suite plan',
  );
  assert.equal(metadata.planSha256, frozen.sha256, 'Native Run plan digest differs');
  assert.equal(report.planSha256, frozen.sha256, 'Native report plan digest differs');
  assert.equal(report.runId, metadata.runId, 'Native Run identity differs');
  await verifyIndependentIntegrity(run, plan, metadata, report);
  assert.deepEqual(
    report.cases.map(({ caseKey }) => caseKey).sort(),
    items.map(({ id, revision }) => id + '@' + revision).sort(),
    'Native report must contain every planned Case',
  );
  assert.ok(report.counts && Number.isInteger(report.planned), 'Invalid V4 report');
  assert.equal(
    exit,
    report.counts.pass === report.planned ? 0 : 1,
    'V4 exit code disagrees with the archived verdicts',
  );
  return { path, report, sha256: hashBytes(await readFile(path)) };
}
