import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { promisify } from 'node:util';
import { combine, freezeControlled, runControlled } from './harness/controlled.mjs';
import { hashBytes, jsonBytes, readJson, writeJson, writeText } from './harness/files.mjs';
import { productIdentity } from './harness/product-identity.mjs';

const exec = promisify(execFile);
const source = dirname(fileURLToPath(import.meta.url));
const root = dirname(source);
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    list: { type: 'boolean' },
    setup: { type: 'string' },
    out: { type: 'string' },
    case: { type: 'string', multiple: true },
    parallel: { type: 'string' },
    repeat: { type: 'string' },
  },
});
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

async function runV4(items, setup, folder, parallel, repeat) {
  const cli = join(source, 'harness', 'eval.mjs');
  const plan = join(folder, 'plan.json');
  const run = join(folder, 'run');
  const execute = async (args, log, preserveVerdicts = false) => {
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
  };
  await execute(
    [
      'plan',
      '--setup',
      setup,
      '--out',
      plan,
      '--parallel',
      String(parallel),
      '--repeat',
      String(repeat),
      ...items.flatMap(({ path }) => ['--case', path]),
    ],
    'plan.log',
  );
  const exit = await execute(
    ['run', '--setup', setup, '--plan', plan, '--out', run],
    'run.log',
    true,
  );
  const [file, ...extra] = (await readdir(run)).filter((name) =>
    /^eval-\d{4}-\d{2}-\d{2}\.json$/.test(name),
  );
  assert.ok(file && !extra.length, 'Expected one original public report');
  const path = join(run, file);
  const report = await readJson(path);
  await readJson(join(run, 'run-archive-integrity.json'));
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
  const tests = new Map(
    await Promise.all(
      controlled.map(async (entry) => [entry.id, await freezeControlled(root, entry.definition)]),
    ),
  );
  await mkdir(out, { mode: 0o700 });
  await writeJson(join(out, 'suite.json'), registry);
  await writeJson(join(out, 'suite-plan.json'), {
    ...registry,
    build,
    repeat,
    parallel,
    definitions: selected.map(({ definition, id }) => ({
      definition,
      sha256: hashBytes(jsonBytes(definition)),
      ...(tests.has(id) && { tests: tests.get(id) }),
    })),
  });
  const results = new Map();
  for (const { id, definition } of controlled)
    results.set(id, await runControlled(root, join(out, id), definition, tests.get(id), repeat));
  if (controlled.length) await verifyProduct(build);
  const native = selected.filter(({ executor }) => executor === 'v4');
  if (native.length) {
    const { path, report, sha256 } = await runV4(native, setup, out, parallel, repeat);
    for (const entry of native) {
      const { verdict } = report.cases.find(
        ({ caseKey }) => caseKey === `${entry.id}@${entry.revision}`,
      );
      results.set(entry.id, { verdict, reports: [{ path: relative(out, path), sha256 }] });
    }
  }
  for (const entry of selected.filter(({ executor }) => executor === 'independent')) {
    const directory = join(out, entry.id);
    await mkdir(directory, { mode: 0o700 });
    const rounds = [];
    for (let round = 1; round <= repeat; round++) {
      const folder = join(directory, 'round-' + round);
      await mkdir(folder, { mode: 0o700 });
      const { report, path, sha256 } = await runV4(
        [entry],
        setup,
        folder,
        Math.max(2, parallel),
        1,
      );
      rounds.push({ round, verdict: report.cases[0].verdict, path: relative(out, path), sha256 });
    }
    results.set(entry.id, { verdict: combine(rounds.map(({ verdict }) => verdict)), rounds });
  }
  const records = cases.map((entry) => ({ ...entry, ...results.get(entry.id) }));
  const counts = { pass: 0, fail: 0, unknown: 0, not_executed: 0 };
  for (const { verdict } of records) counts[verdict]++;
  await writeJson(join(out, 'reports.json'), {
    id: suite.id,
    revision: suite.revision,
    repeat,
    build,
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
  console.log(JSON.stringify({ counts, report: join(out, 'reports.json') }, null, 2));
  if (counts.pass !== records.length) process.exitCode = 1;
}
