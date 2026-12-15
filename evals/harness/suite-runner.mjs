import { mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { schedule } from './scheduler.mjs';
import { prepareControlled } from './controlled-environment.mjs';
import { combine } from './controlled-score.mjs';
import { runControlled } from './controlled.mjs';
import { planV4, runV4 } from './native-runner.mjs';
import { hashBytes, jsonBytes, readJson, writeJson, writeText } from './files.mjs';
import { runPermissionGate } from './native-permission-gate.mjs';
import { freezeSuiteScore } from './public-suite-score.mjs';
import { assertEvalModel, explicitEvalModel } from './product-runtime.mjs';

export async function runSuite({
  source,
  registry,
  selected,
  setup,
  out,
  parallel,
  repeat,
  model,
}) {
  const root = dirname(source);
  const { cases, ...suite } = registry;
  const setupBuild = await readJson(join(setup, 'build.json'));
  const modelOverride = explicitEvalModel(model);
  if (setupBuild.decisionModelId !== undefined) assertEvalModel(setupBuild.decisionModelId);
  const build =
    modelOverride === undefined ? setupBuild : { ...setupBuild, decisionModelId: modelOverride };
  const controlled = selected.filter(({ executor }) => executor === 'controlled');
  await mkdir(out, { mode: 0o700 });
  const { tests, controlledSource, withEnvironment } = await prepareControlled({
    root,
    source,
    out,
    controlled,
    build,
  });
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
      group.frozen = await planV4(
        group.items.map((entry) => ({ ...entry, path: join(source, 'cases', entry.file) })),
        setup,
        group.folder,
        group.parallel,
        group.repeat,
        modelOverride,
      );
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
  await withEnvironment(async (controlledRoot) => {
    // These tests share a frozen checkout. Keep admission serial.
    await schedule(controlled, {
      parallel: 1,
      execute: async ({ id, definition }) => {
        results.set(
          id,
          await runControlled(
            root,
            controlledRoot,
            join(out, id),
            definition,
            tests.get(id),
            repeat,
          ),
        );
      },
    });
  });
  for (const group of groups) {
    const runOnce = async (folder) => {
      try {
        if (!group.frozen) return { verdict: 'not_executed', reason: group.error };
        if (permissionGate?.verdict !== 'pass')
          return { verdict: 'not_executed', reason: 'Native permissions preflight did not pass' };
        return await runV4(group.items, setup, folder, group.frozen, modelOverride);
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
      `Suite ${suite.id} r${suite.revision} · ${records.length} Cases · ${repeat} round(s)` +
        (build.decisionModelId ? ` · model ${build.decisionModelId}` : ''),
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
  return counts;
}
