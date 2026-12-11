import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir, realpath, rm, symlink } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { promisify } from 'node:util';
import { combine, freezeControlled, runControlled } from './harness/controlled.mjs';
import { hashBytes, jsonBytes, readJson, writeJson, writeText } from './harness/files.mjs';
import { runPermissionGate } from './harness/native-permission-gate.mjs';
import { verifyIndependentIntegrity } from './harness/suite-integrity.mjs';
import { freezeSuiteScore, scorePublicSuite } from './harness/public-suite-score.mjs';
import { productIdentity } from './harness/product-identity.mjs';

const exec = promisify(execFile);
const source = dirname(fileURLToPath(import.meta.url));
const root = dirname(source);
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    list: { type: 'boolean' },
    'full-suite': { type: 'boolean' },
    setup: { type: 'string' },
    out: { type: 'string' },
    case: { type: 'string', multiple: true },
    parallel: { type: 'string' },
    repeat: { type: 'string' },
  },
});
if (positionals[0] === 'score') {
  assert.deepEqual(positionals, ['score']);
  assert.deepEqual(
    Object.keys(values).sort(),
    values['full-suite'] ? ['full-suite', 'out'] : ['out'],
  );
  const report = await scorePublicSuite(resolve(values.out));
  if (values['full-suite']) {
    const catalog = JSON.parse(
      (await exec(process.execPath, [fileURLToPath(import.meta.url), 'suite', '--list'])).stdout,
    );
    const selected = report.cases.map(({ id, revision, executor, file }) => ({
      id,
      revision,
      executor,
      file,
    }));
    assert.deepEqual(
      { id: report.id, revision: report.revision, cases: selected },
      catalog,
      'Archive does not cover the full current public Suite',
    );
  }
  console.log(jsonBytes(report));
  process.exit(0);
}
assert.ok(!values['full-suite'], '--full-suite requires score');
assert.deepEqual(
  positionals,
  ['suite'],
  'Usage: run.mjs suite --list or suite --setup DIR --out DIR',
);

const suite = await readJson(join(source, 'suite.json'));
const entries = await Promise.all(
  [
    ...suite.cases.map((file) => ['v4', 'cases', file]),
    ...suite.independentCases.map((file) => ['independent', 'cases', file]),
    ...suite.controlledCases.map((file) => ['controlled', 'controlled', file]),
  ].map(async ([executor, folder, file]) => {
    assert.match(file, /^[A-Z0-9-]+\.json$/);
    const path = join(source, folder, file);
    const definition = await readJson(path);
    assert.equal(file, definition.id + '.json');
    assert.ok(Number.isInteger(definition.revision) && definition.revision > 0);
    return { id: definition.id, revision: definition.revision, executor, file, path, definition };
  }),
);
const ids = new Set(entries.map(({ id }) => id));
assert.equal(ids.size, entries.length, 'Duplicate Case in Suite');
const chosen = values.case ?? [...ids];
assert.equal(new Set(chosen).size, chosen.length, 'Duplicate Case selection');
for (const id of chosen) assert.ok(ids.has(id), 'Unknown public Case: ' + id);
const selected = entries.filter(({ id }) => chosen.includes(id));
const cases = selected.map(({ id, revision, executor, file }) => ({
  id,
  revision,
  executor,
  file,
}));
const registry = { id: suite.id, revision: suite.revision, cases };

const cli = join(source, 'harness', 'eval.mjs');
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
async function planV4(items, setup, folder, parallel, repeat) {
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
async function runV4(items, setup, folder, frozen) {
  const run = join(folder, 'run');
  const exit = await executeV4(
    folder,
    ['run', '--setup', setup, '--plan', frozen.path, '--out', run],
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

async function verifyProduct(build) {
  const identity = await productIdentity(root);
  assert.equal(identity.commitSha, build.commitSha);
  assert.equal(identity.artifactSha256, build.buildSha256);
}

if (values.list) {
  assert.ok(
    !values.setup && !values.out && !values.repeat && !values.parallel,
    'Use --list alone or with --case',
  );
  console.log(JSON.stringify(registry, null, 2));
} else {
  assert.ok(values.setup && values.out, 'Supply --setup and --out');
  const parallel = Number(values.parallel ?? 1);
  const repeat = Number(values.repeat ?? 1);
  assert.ok(
    Number.isInteger(parallel) && parallel >= 1 && parallel <= 8,
    'Parallelism must be 1–8',
  );
  assert.ok([1, 3].includes(repeat), 'Repeat must be 1 or 3');
  const setup = resolve(values.setup);
  const out = resolve(values.out);
  const build = await readJson(join(setup, 'build.json'));
  const controlled = selected.filter(({ executor }) => executor === 'controlled');
  if (controlled.length) {
    assert.equal(
      await realpath(build.productRoot),
      root,
      'Run controlled Cases from their built checkout',
    );
    await verifyProduct(build);
  }
  await mkdir(out, { mode: 0o700 });
  const controlledRoot = join(await realpath(out), 'controlled-inputs');
  if (controlled.some(({ definition }) => definition.tests.length)) {
    const directory = join(controlledRoot, 'evals', 'controlled');
    const originals = join(source, 'controlled');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    for (const name of (await readdir(originals)).sort()) {
      if (/^[A-Za-z0-9_.-]+\.(mjs|json)$/.test(name))
        await copyFile(join(originals, name), join(directory, name));
    }
    for (const name of ['apps', 'packages', 'plugins'])
      await symlink(join(root, name), join(controlledRoot, name));
  }
  const inventory = await readdir(join(controlledRoot, 'evals', 'controlled')).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const controlledSource = Object.fromEntries(
    await Promise.all(
      inventory
        .sort()
        .map(async (name) => [
          name,
          hashBytes(await readFile(join(controlledRoot, 'evals', 'controlled', name))),
        ]),
    ),
  );
  const tests = new Map(
    await Promise.all(
      controlled.map(async (entry) => [
        entry.id,
        await freezeControlled(controlledRoot, entry.definition),
      ]),
    ),
  );
  const native = selected.filter(({ executor }) => executor === 'v4');
  const independent = selected.filter(({ executor }) => executor === 'independent');
  const groups = [
    ...(native.length ? [{ folder: out, items: native, parallel, repeat }] : []),
    ...independent.map((entry) => ({
      folder: join(out, entry.id),
      items: [entry],
      parallel: Math.max(2, parallel),
      repeat: 1,
    })),
  ];
  for (const group of groups) {
    await mkdir(group.folder, { recursive: true, mode: 0o700 });
    try {
      group.frozen = await planV4(group.items, setup, group.folder, group.parallel, group.repeat);
    } catch (error) {
      group.error = error.message;
    }
  }
  const scoring = await freezeSuiteScore(source, out);
  await writeJson(join(out, 'suite.json'), registry);
  await writeJson(join(out, 'suite-plan.json'), {
    ...registry,
    build,
    repeat,
    parallel,
    controlledSource,
    scoring,
    nativePlans: groups.map(({ items, frozen, error }) => ({
      cases: items.map(({ id }) => id),
      ...(frozen ? { path: relative(out, frozen.path), sha256: frozen.sha256 } : { error }),
    })),
    definitions: selected.map(({ definition, id }) => ({
      definition,
      sha256: hashBytes(jsonBytes(definition)),
      ...(tests.has(id) && { tests: tests.get(id) }),
    })),
  });
  let permissionGate;
  if (groups.some(({ frozen }) => frozen)) {
    const path = join(out, 'native-permission-gate.json');
    try {
      const { verdict } = await runPermissionGate(await realpath(build.productRoot), path);
      permissionGate = {
        verdict,
        path: relative(out, path),
        sha256: hashBytes(await readFile(path)),
      };
    } catch (error) {
      permissionGate = { verdict: 'unknown', reason: error.message };
    }
  }
  const results = new Map();
  try {
    for (const { id, definition } of controlled)
      results.set(
        id,
        await runControlled(root, controlledRoot, join(out, id), definition, tests.get(id), repeat),
      );
  } finally {
    if (inventory.length)
      for (const name of ['apps', 'packages', 'plugins'])
        await rm(join(controlledRoot, name), { force: true });
  }
  if (controlled.length) await verifyProduct(build);
  for (const group of groups) {
    const runOnce = async (folder) => {
      try {
        if (!group.frozen) return { verdict: 'not_executed', reason: group.error };
        if (permissionGate?.verdict !== 'pass')
          return { verdict: 'not_executed', reason: 'Native permissions preflight did not pass' };
        return await runV4(group.items, setup, folder, group.frozen);
      } catch (error) {
        return { verdict: 'unknown', reason: error.message };
      }
    };
    if (group.folder === out) {
      const nativeRun = await runOnce(out);
      for (const entry of group.items) {
        if (!nativeRun.report) {
          results.set(entry.id, nativeRun);
          continue;
        }
        const { verdict } = nativeRun.report.cases.find(
          ({ caseKey }) => caseKey === `${entry.id}@${entry.revision}`,
        );
        results.set(entry.id, {
          verdict,
          reports: [{ path: relative(out, nativeRun.path), sha256: nativeRun.sha256 }],
        });
      }
    } else {
      const [entry] = group.items;
      const rounds = [];
      for (let round = 1; round <= repeat; round++) {
        const folder = join(group.folder, 'round-' + round);
        await mkdir(folder, { mode: 0o700 });
        const nativeRun = await runOnce(folder);
        rounds.push(
          nativeRun.report
            ? {
                round,
                verdict: nativeRun.report.cases[0].verdict,
                path: relative(out, nativeRun.path),
                sha256: nativeRun.sha256,
              }
            : { round, ...nativeRun },
        );
      }
      const nativeVerdict = combine(rounds.map(({ verdict }) => verdict));
      results.set(entry.id, {
        verdict: permissionGate ? combine([permissionGate.verdict, nativeVerdict]) : nativeVerdict,
        ...(permissionGate && { permissionGate }),
        rounds,
      });
    }
  }
  const records = cases.map((entry) => ({ ...entry, ...results.get(entry.id) }));
  const counts = { pass: 0, fail: 0, unknown: 0, not_executed: 0 };
  for (const { verdict } of records) counts[verdict]++;
  await writeJson(join(out, 'reports.json'), {
    id: suite.id,
    revision: suite.revision,
    repeat,
    build,
    ...(permissionGate && { permissionGate }),
    counts,
    cases: records,
  });
  await writeText(
    join(out, 'reports.md'),
    [
      '# Public HH evaluation',
      '',
      `Suite ${suite.id} r${suite.revision} · ${records.length} Cases · ${repeat} round(s)`,
      '',
      `Pass ${counts.pass} · Fail ${counts.fail} · Unknown ${counts.unknown} · Not executed ${counts.not_executed}`,
      '',
      '| Case | Executor | Verdict |',
      '| --- | --- | --- |',
      ...records.map(
        ({ id, revision, executor, verdict }) => `| ${id}@${revision} | ${executor} | ${verdict} |`,
      ),
      '',
    ].join('\n'),
  );
  await writeJson(join(out, 'public-suite-integrity.json'), {
    planSha256: hashBytes(await readFile(join(out, 'suite-plan.json'))),
    reportSha256: hashBytes(await readFile(join(out, 'reports.json'))),
  });
  console.log(JSON.stringify({ counts, report: join(out, 'reports.json') }, null, 2));
  if (counts.pass !== records.length) process.exitCode = 1;
}
