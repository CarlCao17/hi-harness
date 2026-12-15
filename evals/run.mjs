import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { jsonBytes, readJson } from './harness/files.mjs';
import { scorePublicSuite } from './harness/public-suite-score.mjs';
import { discoverCases, selectCases } from './harness/catalog.mjs';
import { runSuite } from './harness/suite-runner.mjs';

const source = dirname(fileURLToPath(import.meta.url));

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    list: { type: 'boolean' },
    'full-suite': { type: 'boolean' },
    setup: { type: 'string' },
    out: { type: 'string' },
    suite: { type: 'string', multiple: true },
    case: { type: 'string', multiple: true },
    parallel: { type: 'string' },
    repeat: { type: 'string' },
    model: { type: 'string' },
  },
});
async function selection(filters) {
  const { id, revision } = await readJson(join(source, 'suite.json'));
  const selected = selectCases(await discoverCases(join(source, 'cases')), filters);
  const cases = selected.map(({ definition, ...entry }) => entry);
  return { selected, registry: { id, revision, cases } };
}

if (positionals[0] === 'score') {
  assert.deepEqual(positionals, ['score']);
  assert.deepEqual(
    Object.keys(values).sort(),
    values['full-suite'] ? ['full-suite', 'out'] : ['out'],
  );
  const report = await scorePublicSuite(resolve(values.out));
  if (values['full-suite']) {
    const { registry: catalog } = await selection({});
    const selected = report.cases.map(
      ({ id, revision, executor, suites, definitionSha256, file }) => ({
        id,
        revision,
        executor,
        suites,
        definitionSha256,
        file,
      }),
    );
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

const { selected, registry } = await selection(values);
if (values.list) {
  assert.ok(
    !values.setup && !values.out && !values.repeat && !values.parallel && !values.model,
    'Use --list alone or with --suite and --case',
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
  const counts = await runSuite({
    source,
    registry,
    selected,
    setup,
    out,
    parallel,
    repeat,
    model: values.model,
  });
  console.log(JSON.stringify({ counts, report: join(out, 'reports.json') }, null, 2));
  if (counts.pass !== selected.length) process.exitCode = 1;
}
