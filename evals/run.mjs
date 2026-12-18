import { gitState, systemEnv } from './core/platform.mjs';
import { configure } from './environments/config.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { discover, select, plan } from './core/catalog.mjs';
import { bytes, write, moduleRef, codeHashes } from './core/files.mjs';
import { journals } from './trajectories/journal.mjs';
import { selectTraces } from './trajectories/read.mjs';
import { freeze, seal, restore } from './core/archive.mjs';
import { schedule } from './core/scheduler.mjs';
import { dispatch } from './core/process.mjs';

const many = /** @type {const} */ ({ type: 'string', multiple: true });
const single = /** @type {const} */ ({ type: 'string', multiple: false });
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    case: many,
    suite: many,
    tier: many,
    tag: many,
    scope: many,
    stage: many,
    list: { type: 'boolean' },
    out: single,
    trial: single,
    sample: single,
    channel: single,
    parallel: single,
    repeat: single,
  },
});
assert.equal(positionals.length, 1, 'Use suite, score or trace');
const [command] = positionals;
if (command === 'trace') {
  assert.ok(
    values.out &&
      Object.keys(values).every((k) => ['out', 'trial', 'channel', 'case', 'sample'].includes(k)),
    'Trace requires --out and optional --trial, --case, --sample, --channel',
  );
  const archive = await restore(resolve(values.out), { includeTraces: true });
  process.stdout.write(bytes(selectTraces(archive, values)));
} else if (command === 'score') {
  assert.deepEqual(Object.keys(values), ['out']);
  const { score } = await import('./core/score.mjs');
  process.stdout.write(bytes(await score(resolve(values.out))));
} else {
  assert.equal(command, 'suite');
  assert.ok(
    !['trial', 'sample', 'channel'].some((k) => k in values),
    'Use trace for --trial, --sample and --channel',
  );
  const selected = select(await discover(), values);
  if (values.list) {
    console.log(
      bytes(
        selected.map(({ spec, hash, samples, stages }) => ({
          id: spec.id,
          tier: spec.tier ?? 'regression',
          stages,
          scope: spec.scope,
          suites: spec.suites,
          tags: spec.tags ?? [],
          samples: samples.length,
          hash,
        })),
      ),
    );
  } else {
    assert.ok(values.out, 'Provide an unused --out directory');
    const out = resolve(values.out);
    const parallel = Number(values.parallel ?? 1);
    assert.ok(Number.isInteger(parallel) && parallel >= 1 && parallel <= 8, 'Invalid parallelism');
    const frozen = plan(selected, Number(values.repeat ?? 1));
    const scoring = {};
    for (const name of ['metrics', 'score']) scoring[name] = (await moduleRef('core', name)).hash;
    const trace = { version: 1, suiteRunId: randomUUID() };
    const metadata = {
      ...gitState(),
      modules: await codeHashes(),
      node: process.version,
      scoring,
      trace,
    };
    const settings = await configure(selected);
    Object.assign(metadata, settings.metadata);
    const manifest = await freeze(out, frozen, metadata);
    const journal = journals(out, trace.suiteRunId, frozen.execution);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    const results = await schedule(frozen.execution, {
      parallel,
      signal: controller.signal,
      observe: (job, kind, fields) => journal.record(job, 'engineering', kind, fields),
      execute: (job, signal) =>
        dispatch(job, signal, settings.environmentFor(job), (channel, kind, fields) =>
          journal.record(job, channel, kind, fields),
        ),
    });
    const traces = await journal.index();
    await seal(out, results, manifest, traces);
    const traceErrors = traces.filter((t) => t.error).length;
    if (traceErrors) console.error('Attempts with trace errors:', traceErrors);
    // Run the same offline entry point as a later replay, after all environments close.
    const report = JSON.parse(
      execFileSync(process.execPath, [fileURLToPath(import.meta.url), 'score', '--out', out], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: systemEnv(),
      }),
    );
    await write(join(out, 'report.json'), report);
    console.log(bytes({ counts: report.counts, report: join(out, 'report.json') }));
    if (traceErrors || report.counts.pass !== results.length) process.exitCode = 1;
  }
}
