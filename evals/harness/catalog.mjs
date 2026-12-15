import assert from 'node:assert/strict';
import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateControlledSample } from './controlled-contract.mjs';
import { readJson, hashBytes, jsonBytes } from './files.mjs';

const token = /^[A-Za-z0-9_-]+$/;
const valid = (s) => typeof s === 'string' && token.test(s);
async function readData(dir, name) {
  const file = join(dir, name);
  assert.ok((await lstat(file)).isFile(), 'Expected a regular file: ' + file);
  return readJson(file);
}

// Discovery never imports case code or executes a product. Ground truth is joined by
// sample identity, so reordering either file cannot silently change the labels.
async function loadCase(root, dir) {
  const [spec, inputs, gt] = await Promise.all(
    ['case.json', 'inputs.json', 'gt.json'].map((name) => readData(dir, name)),
  );
  const { id, revision, executor, suites, environment, grader } = spec;
  assert.ok(valid(id) && Number.isSafeInteger(revision) && revision > 0, 'Invalid case identity');
  assert.ok(
    Array.isArray(suites) &&
      suites.length &&
      suites.every(valid) &&
      suites.length === new Set(suites).size,
    'Invalid suites',
  );
  assert.ok(['v4', 'independent', 'controlled'].includes(executor), 'Unknown executor');
  assert.ok(
    Array.isArray(inputs) && gt && typeof gt === 'object' && !Array.isArray(gt),
    'Invalid input/GT',
  );
  const ids = inputs.map((row) => row.id);
  assert.ok(ids.every(valid) && new Set(ids).size === ids.length, 'Invalid or duplicate sample ID');
  assert.deepEqual([...ids].sort(), Object.keys(gt).sort(), 'Input and GT sample IDs differ');
  assert.ok(!('variants' in spec || 'tests' in spec), 'Declare samples in inputs.json');
  let definition;
  if (executor === 'controlled') {
    assert.equal(environment, 'node-test');
    if (!inputs.length)
      assert.ok(spec.precondition && grader === 'unavailable', 'Missing controlled tests');

    const tests = inputs.map(({ id: sample, file, name, input }) => {
      assert.match(file, /^evals\/controlled\/[\w.-]+\.mjs$/);
      assert.ok(typeof name === 'string' && name.trim(), 'Missing test name');
      const { evidence, required, expected } = gt[sample];
      assert.ok(
        Array.isArray(evidence) &&
          evidence.length &&
          new Set(evidence).size === evidence.length &&
          evidence.every((x) => /^[\w.-]+\.json$/.test(x)),
        'Missing evidence',
      );
      const test = {
        id: sample,
        file,
        name,
        evidence,
        ...(input && { input }),
        ...(expected && { expected }),
        ...(required && { required }),
      };
      validateControlledSample(grader, id, test);
      return test;
    });
    definition = { ...spec, tests };
  } else {
    assert.ok(
      inputs.length && ['webhook', 'triage', 'goal-task', 'visibility'].includes(environment),
      'Invalid native environment',
    );
    const resolveModule = async (name) => {
      assert.match(name, /^(?:\.\/)?[\w-]+\.mjs$/);
      const file = join(name.startsWith('./') ? dir : root, name);
      assert.match(relative(root, file), /^(?:[\w-]+\/)*[\w-]+\.mjs$/);
      assert.ok((await lstat(file)).isFile(), 'Expected a regular script: ' + file);
      return relative(root, file).replaceAll('\\', '/');
    };
    const variants = inputs.map((row) => {
      assert.ok(
        !('gold' in row) && Array.isArray(row.timeline) && row.timeline.length,
        'Invalid input timeline',
      );
      const fixture = row.fixture ?? spec.fixture;
      if (environment === 'visibility') assert.ok(fixture?.prompts?.probe, 'Missing probe prompt');
      if (environment === 'webhook' && fixture?.kind === 'handoff')
        assert.ok(
          fixture.seedTask && fixture.prompts?.main && fixture.prompts?.goal,
          'Incomplete handoff fixture',
        );
      const gold = gt[row.id];
      assert.ok(
        gold && typeof gold === 'object' && !Array.isArray(gold) && Object.keys(gold).length,
        'Empty GT',
      );
      return { ...row, gold };
    });
    definition = {
      ...spec,
      grader: await resolveModule(grader),
      testScript: await resolveModule(spec.testScript),
      variants,
    };
  }
  return {
    id,
    revision,
    executor,
    suites,
    definitionSha256: hashBytes(jsonBytes(definition)),
    file: relative(root, join(dir, 'case.json')).replaceAll('\\', '/'),
    definition,
  };
}

export async function discoverCases(root) {
  const entries = [];
  async function walk(dir) {
    const children = await readdir(dir, { withFileTypes: true });
    if (children.some((child) => child.name === 'case.json')) {
      try {
        entries.push(await loadCase(root, dir));
      } catch (error) {
        throw new Error(relative(root, dir) + ': ' + error.message, { cause: error });
      }
    }
    for (const child of children) {
      if (child.name.startsWith('.') || child.name === 'node_modules') continue;
      if (child.isDirectory()) await walk(join(dir, child.name));
    }
  }
  await walk(root);
  assert.equal(
    new Set(entries.map((row) => row.id)).size,
    entries.length,
    'Duplicate Case in Suite',
  );
  return entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function selectCases(entries, { case: ids = [], suite: suites = [] } = {}) {
  assert.equal(new Set(ids).size, ids.length, 'Duplicate Case selection');
  for (const id of ids)
    assert.ok(
      entries.some((e) => e.id === id),
      'Unknown public Case: ' + id,
    );
  for (const suite of suites)
    assert.ok(
      entries.some((e) => e.definition.suites.includes(suite)),
      'Unknown suite: ' + suite,
    );
  const chosen = entries.filter(
    (e) =>
      (!ids.length || ids.includes(e.id)) &&
      (!suites.length || suites.some((s) => e.definition.suites.includes(s))),
  );
  assert.ok(chosen.length, 'Empty case selection');
  return chosen;
}

export async function readNativeDefinition(file) {
  if (basename(file) !== 'case.json') {
    const compiled = await readJson(resolve(file));
    assert.ok(
      compiled.environment,
      'Supply the case directory manifest or a compiled definition with an environment',
    );
    return compiled;
  }
  const root = fileURLToPath(new URL('../cases', import.meta.url));
  const dir = dirname(resolve(file));
  assert.ok(!relative(root, dir).startsWith('..'), 'Case must be under evals/cases');
  const { definition, executor } = await loadCase(root, dir);
  assert.notEqual(executor, 'controlled', 'Expected native case');
  return definition;
}
