import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { hashBytes, jsonBytes, readJson } from './files.mjs';

const legacySources = ['controlled.mjs', 'files.mjs', 'product-runtime.mjs'];
const scoreSources = [
  'controlled-score.mjs',
  'files.mjs',
  'controlled-graders.mjs',
  'notification-grader.mjs',
];
const digestFile = async (path) => hashBytes(await readFile(path));
export async function freezeSuiteScore(source, out) {
  const folder = join(out, 'suite-scoring');
  await mkdir(folder, { mode: 0o700 });
  return Object.fromEntries(
    await Promise.all(
      scoreSources.map(async (name) => {
        const file = join(folder, name);
        await copyFile(join(source, 'harness', name), file);
        return [name, await digestFile(file)];
      }),
    ),
  );
}

export async function scorePublicSuite(out) {
  const path = (relative) => {
    const result = resolve(out, relative);
    assert.ok(result.startsWith(out + sep), 'Archive inconsistent: path escapes Suite');
    return result;
  };
  const check = async (relative, expected) =>
    assert.equal(await digestFile(path(relative)), expected, 'Archive inconsistent: ' + relative);
  const integrity = await readJson(path('public-suite-integrity.json'));
  await check('suite-plan.json', integrity.planSha256);
  await check('reports.json', integrity.reportSha256);
  const plan = await readJson(path('suite-plan.json'));
  const report = await readJson(path('reports.json'));
  assert.equal(report.id, plan.id);
  assert.equal(report.revision, plan.revision);
  assert.equal(report.repeat, plan.repeat);
  assert.deepEqual(report.build, plan.build);
  const declarations = plan.definitions;
  assert.deepEqual(
    report.cases.map(({ id }) => id),
    declarations.map(({ definition }) => definition.id),
  );
  const legacy = !Object.hasOwn(plan.scoring, 'controlled-score.mjs');
  for (const name of legacy ? legacySources : scoreSources)
    await check(join('suite-scoring', name), plan.scoring[name]);
  for (const [file, sha] of Object.entries(plan.controlledSource))
    await check(join('controlled-inputs', 'evals', 'controlled', file), sha);
  for (const entry of plan.nativePlans) if (entry.path) await check(entry.path, entry.sha256);
  if (report.permissionGate?.path) {
    await check(report.permissionGate.path, report.permissionGate.sha256);
    assert.equal(
      (await readJson(path(report.permissionGate.path))).verdict,
      report.permissionGate.verdict,
    );
  }
  const { scoreControlledTest, combine } = await import(
    pathToFileURL(
      path(legacy ? 'suite-scoring/controlled.mjs' : 'suite-scoring/controlled-score.mjs'),
    ).href
  );
  const nativeReports = new Map();
  const cli = fileURLToPath(new URL('./eval.mjs', import.meta.url));
  async function native(reference, id, revision, expectedPlanSha) {
    await check(reference.path, reference.sha256);
    const dir = dirname(path(reference.path));
    const run = await readJson(join(dir, 'run.json'));
    assert.equal(
      run.planSha256,
      expectedPlanSha,
      'Archive inconsistent: child Run belongs to a different Plan',
    );
    if (!nativeReports.has(dir)) {
      const { stdout } = await promisify(execFile)(process.execPath, [cli, 'score', '--out', dir], {
        maxBuffer: 32 * 1024 * 1024,
      });
      nativeReports.set(dir, JSON.parse(stdout));
    }
    const frozen = nativeReports.get(dir);
    assert.deepEqual(
      frozen,
      await readJson(path(reference.path)),
      'Archive inconsistent: original child report differs from frozen scoring',
    );
    const result = frozen.cases.find(({ caseKey }) => caseKey === id + '@' + revision);
    assert.ok(result, 'Archive inconsistent: missing planned native Case ' + id);
    return result.verdict;
  }

  const counts = { pass: 0, fail: 0, unknown: 0, not_executed: 0 };
  for (const [index, row] of report.cases.entries()) {
    const { definition, tests } = declarations[index];
    assert.equal(row.revision, definition.revision);
    if (row.definitionSha256) {
      assert.equal(
        hashBytes(jsonBytes(definition)),
        row.definitionSha256,
        'Archive inconsistent: case definition',
      );
      assert.equal(declarations[index].sha256, row.definitionSha256);
      if (tests)
        assert.deepEqual(
          tests.map(({ sha256, ...test }) => test),
          definition.tests,
          'Archive inconsistent: controlled sample',
        );
    }
    let verdict;
    if (tests) {
      assert.equal(row.executor, 'controlled');
      assert.equal(row.rounds.length, tests.length ? plan.repeat : 0);
      verdict = tests.length
        ? combine(
            await Promise.all(
              row.rounds.map(async (round, i) => {
                assert.equal(round.round, i + 1);
                assert.equal(round.tests.length, tests.length);
                const values = await Promise.all(
                  round.tests.map(async (record, j) => {
                    const folder = `round-${i + 1}-test-${j + 1}`;
                    const replay = await scoreControlledTest(
                      path(join(row.id, folder)),
                      definition,
                      tests[j],
                      folder,
                      record.exit,
                    );
                    assert.deepEqual(
                      replay,
                      record,
                      'Archive inconsistent: controlled evidence or test ' + row.id,
                    );
                    return replay.verdict;
                  }),
                );
                const state = combine(values);
                assert.equal(
                  round.verdict,
                  state,
                  'Archive inconsistent: controlled round ' + row.id,
                );
                return state;
              }),
            ),
          )
        : 'not_executed';
    } else {
      const entry = plan.nativePlans.find(({ cases }) => cases.includes(row.id));
      assert.ok(entry, 'Archive inconsistent: missing native planned Case ' + row.id);
      const blocked = !entry.path || report.permissionGate?.verdict !== 'pass';
      if (row.executor === 'independent') {
        assert.equal(row.rounds.length, plan.repeat);
        const values = await Promise.all(
          row.rounds.map(async (round, i) => {
            assert.equal(round.round, i + 1);
            const state = round.path
              ? await native(round, row.id, row.revision, entry.sha256)
              : blocked
                ? 'not_executed'
                : 'unknown';
            assert.equal(round.verdict, state, 'Archive inconsistent: independent round');
            return state;
          }),
        );
        verdict = combine([combine(values), report.permissionGate?.verdict].filter(Boolean));
      } else {
        assert.equal(row.executor, 'v4');
        verdict =
          row.reports?.length === 1
            ? await native(row.reports[0], row.id, row.revision, entry.sha256)
            : blocked
              ? 'not_executed'
              : 'unknown';
      }
    }
    assert.equal(row.verdict, verdict, 'Archive inconsistent: Suite verdict ' + row.id);
    counts[verdict]++;
  }
  assert.deepEqual(report.counts, counts, 'Archive inconsistent: Suite fixed denominator');
  return report;
}
