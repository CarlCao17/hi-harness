import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hashBytes, jsonBytes } from './files.mjs';

const name = 'suite-round-integrity.json';
const verdictDigest = (report) =>
  hashBytes(
    jsonBytes(report.cases.map(({ id, status, productBuild }) => ({ id, status, productBuild }))),
  );
const readJson = async (path) => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
};

async function hashEvidence(directory, path) {
  try {
    return hashBytes(await readFile(resolve(directory, path)));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error('Archive inconsistent: missing original V4 evidence ' + path);
  }
}

export async function verifyLegacyV4Evidence(live) {
  if (!live) return;
  const refs = live.data.slots.flatMap(({ slotId, checks }) =>
    checks.flatMap(({ refs }) => refs.map(({ path }) => join('slots', slotId, path))),
  );
  await Promise.all([...new Set(refs)].map((path) => hashEvidence(live.dir, path)));
}

async function freezeV4Evidence(directory, slots) {
  const files = [];
  for (const { slotId } of slots) {
    const prefix = join('slots', slotId);
    // Product and native workspaces can contain local credentials. Freeze only
    // the Trial metadata and its explicit evidence archive.
    const slot = await readdir(join(directory, prefix), { withFileTypes: true }).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    files.push(
      ...slot
        .filter((entry) => entry.isFile() && entry.name !== 'trial-recovery.json')
        .map(({ name }) => join(prefix, name)),
    );
    if (slot.some((entry) => entry.name === 'evidence' && entry.isDirectory())) {
      const entries = await readdir(join(directory, prefix, 'evidence'), { withFileTypes: true });
      files.push(
        ...entries
          .filter((entry) => entry.isFile())
          .map(({ name }) => join(prefix, 'evidence', name)),
      );
    }
  }
  return Object.fromEntries(
    await Promise.all(
      files.sort().map(async (path) => [path, await hashEvidence(directory, path)]),
    ),
  );
}

export async function saveRoundIntegrity(dir, report) {
  const live = join(dir, 'v4/run');
  const raw = report.roundIdentity.v4?.reportSha256
    ? await readJson(join(live, 'suite-round.json'))
    : undefined;
  const v4 = raw ? await freezeV4Evidence(live, raw.slots) : {};
  const integrity = {
    version: 1,
    identitySha256: hashBytes(jsonBytes(report.roundIdentity)),
    verdictsSha256: verdictDigest(report),
    v4,
  };
  await writeFile(join(dir, name), jsonBytes(integrity), { flag: 'wx', mode: 0o600 });
}

export async function readRoundIntegrity(dir, report) {
  const catalog =
    (await readJson(join(dir, 'suite.json'))) ?? (await readJson(join(dirname(dir), 'suite.json')));
  const reference = resolve(dir, report.integrityManifest ?? name);
  const integrity = await readJson(reference);
  if (!integrity) {
    assert.ok(
      report.reportSchemaVersion !== 3 && !catalog?.archiveProtocol && !report.integrityManifest,
      'Archive inconsistent: missing Suite integrity manifest',
    );
    return undefined;
  }
  assert.equal(integrity.version, 1, 'Archive inconsistent: Suite integrity version');
  assert.equal(
    hashBytes(jsonBytes(report.roundIdentity)),
    integrity.identitySha256,
    'Archive inconsistent: Suite round identity differs from the integrity manifest',
  );
  assert.equal(
    verdictDigest(report),
    integrity.verdictsSha256,
    'Archive inconsistent: stored verdict or build differs from the integrity manifest',
  );
  return { file: reference, data: integrity };
}

export async function verifyRoundV4Integrity(integrity, live) {
  if (!integrity) return verifyLegacyV4Evidence(live);
  if (!live) {
    assert.deepEqual(integrity.data.v4, {}, 'Archive inconsistent: missing original V4 run');
    return;
  }
  const archived = integrity.data.v4;
  const current = await freezeV4Evidence(live.dir, live.data.slots);
  for (const [path, expected] of Object.entries(archived)) {
    assert.ok(
      Object.hasOwn(current, path),
      'Archive inconsistent: missing original V4 evidence ' + path,
    );
    assert.equal(
      current[path],
      expected,
      'Archive inconsistent: V4 evidence hash differs for ' + path,
    );
  }
  assert.deepEqual(
    Object.keys(current),
    Object.keys(archived).sort(),
    'Archive inconsistent: V4 evidence inventory differs from the integrity manifest',
  );
  for (const { slotId, checks, trialId, endedAt, verdict } of live.data.slots) {
    const required = [
      ...(trialId ? ['admitted.json'] : []),
      ...(endedAt ? ['trial.json'] : []),
      ...(verdict === 'pass' && trialId ? ['result.json'] : []),
      ...checks.flatMap(({ refs }) => refs.map(({ path }) => path)),
    ];
    for (const path of required) {
      const file = join('slots', slotId, path);
      assert.ok(
        Object.hasOwn(archived, file),
        'Archive inconsistent: missing required V4 evidence digest ' + file,
      );
    }
  }
}

const v4Name = 'run-archive-integrity.json';

export async function saveIndependentIntegrity(dir, report) {
  const run = await readJson(join(dir, 'run.json'));
  const manifest = {
    version: run.archiveIntegrityVersion,
    runSha256: hashBytes(jsonBytes(run)),
    reportSha256: hashBytes(jsonBytes(report)),
    v4: await freezeV4Evidence(dir, report.slots),
  };
  await writeFile(join(dir, v4Name), jsonBytes(manifest), { flag: 'wx', mode: 0o600 });
}

async function frozenArchiveVersion(dir, plan) {
  const declared = plan.archiveIntegrityVersion;
  assert.ok(
    declared === undefined || [1, 2].includes(declared),
    'Archive inconsistent: unsupported independent V4 Plan protocol',
  );
  let fromRunner;
  if (plan.codeArchive === 'code') {
    // Early manifest-enabled Runners recorded the protocol on Run only. Their
    // frozen evaluator distinguishes them from pre-protocol archives.
    const runner = await readFile(join(dir, 'code', 'harness', 'eval.mjs'), 'utf8');
    const version = /^\s*archiveIntegrityVersion: ([12]),\s*$/m.exec(runner)?.[1];
    fromRunner = version === undefined ? undefined : Number(version);
  }
  if (declared !== undefined)
    assert.equal(
      declared,
      fromRunner,
      'Archive inconsistent: independent V4 Plan protocol differs from frozen Runner',
    );
  return declared ?? fromRunner;
}

async function verifyFrozenVerdicts(dir, report) {
  const evalCli = fileURLToPath(new URL('./eval.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [evalCli, 'score', '--out', dir], {
    maxBuffer: 32 * 1024 * 1024,
  });
  const { cases, slots } = JSON.parse(stdout);
  assert.equal(
    hashBytes(jsonBytes({ cases: report.cases, slots: report.slots })),
    hashBytes(jsonBytes({ cases, slots })),
    'Archive inconsistent: original V4 verdicts differ from frozen scoring',
  );
}

export async function verifyIndependentIntegrity(dir, plan, run, report, { replay = true } = {}) {
  const expected = await frozenArchiveVersion(dir, plan);
  assert.ok(
    run.archiveIntegrityVersion === undefined || [1, 2].includes(run.archiveIntegrityVersion),
    'Archive inconsistent: unsupported independent V4 Run protocol',
  );
  if (expected !== undefined)
    assert.equal(
      run.archiveIntegrityVersion,
      expected,
      'Archive inconsistent: independent V4 Run protocol does not match frozen Plan',
    );
  const manifest = await readJson(join(dir, v4Name));
  if (!manifest) {
    assert.ok(
      run.archiveIntegrityVersion === undefined,
      'Archive inconsistent: missing independent V4 integrity manifest',
    );
    if (replay) {
      await verifyLegacyV4Evidence({ dir, data: report });
      await verifyFrozenVerdicts(dir, report);
    }
    return;
  }
  assert.ok(
    [1, 2].includes(manifest.version) && manifest.version === run.archiveIntegrityVersion,
    'Archive inconsistent: independent V4 integrity version',
  );
  if (manifest.version === 2)
    assert.equal(
      hashBytes(jsonBytes(run)),
      manifest.runSha256,
      'Archive inconsistent: independent V4 Run digest',
    );
  assert.equal(
    hashBytes(jsonBytes(report)),
    manifest.reportSha256,
    'Archive inconsistent: independent V4 report digest',
  );
  await verifyRoundV4Integrity({ data: manifest }, { dir, data: report });
  if (replay) await verifyFrozenVerdicts(dir, report);
}
