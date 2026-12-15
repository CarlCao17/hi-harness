import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { hashBytes, jsonBytes, optionalJson, readJson, writeJson } from './files.mjs';
import { runPermissionGate } from './native-permission-gate.mjs';
import { assertBuiltPermissionsProfile } from './harness-setup.mjs';
import { groupExists, processIdentity, reclaim, recoverOwnedGroup } from './process-owner.mjs';

import { assertEvalModel, explicitEvalModel, publicEvalEnvironment } from './product-runtime.mjs';
import { productIdentity } from './product-identity.mjs';
import { buildReport, localReportDate, saveReport, validateCaseMetrics } from './report.mjs';
import { slotVerdict, trialCodexHome } from './trial-integrity.mjs';
import { saveIndependentIntegrity, verifyIndependentIntegrity } from './suite-integrity.mjs';

import { schedule } from './scheduler.mjs';
import { readNativeDefinition } from './catalog.mjs';
const root = fileURLToPath(new URL('.', import.meta.url));
const load = async (name, from) => import(pathToFileURL(await codePath(name, from)).href);
const digest = (value) => hashBytes(jsonBytes(value));
const clock = () => new Date().toISOString();
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id);
const moduleName = (name) => typeof name === 'string' && /^[a-zA-Z0-9_-]+\.mjs$/.test(name);

async function codeFiles(harnessRoot) {
  const files = [];
  async function walk(prefix, recursive) {
    for (const entry of await readdir(join(harnessRoot, prefix), { withFileTypes: true })) {
      if (entry.isFile() && moduleName(entry.name)) files.push(prefix + entry.name);
      if (
        recursive &&
        entry.isDirectory() &&
        /^[a-zA-Z0-9_-]+$/.test(entry.name) &&
        entry.name !== 'node_modules'
      )
        await walk(prefix + entry.name + '/', true);
    }
  }
  await walk('', false);
  await walk('../cases/', true);
  return files.sort();
}

async function codeIdentity(harnessRoot = root) {
  const names = await codeFiles(harnessRoot);
  return digest(
    await Promise.all(
      names.map(async (name) => [name, hashBytes(await readFile(join(harnessRoot, name)))]),
    ),
  );
}

async function freezeCode(out, plan) {
  const harnessRoot = join(out, plan.codeArchive, 'harness');
  await mkdir(harnessRoot, { recursive: true, mode: 0o700 });
  await mkdir(join(harnessRoot, '../cases'), { mode: 0o700 });
  for (const name of await codeFiles(root)) {
    await mkdir(dirname(join(harnessRoot, name)), { recursive: true, mode: 0o700 });
    await copyFile(join(root, name), join(harnessRoot, name));
  }
  assert.equal(await codeIdentity(harnessRoot), plan.codeIdentity, 'Code changed during snapshot');
  return harnessRoot;
}

async function archivedCode(out, plan) {
  if (plan.codeArchive === undefined) return root;
  assert.equal(plan.codeArchive, 'code', 'Unknown evaluation code archive');
  const harnessRoot = await realpath(join(out, plan.codeArchive, 'harness'));
  assert.equal(
    await codeIdentity(harnessRoot),
    plan.codeIdentity,
    'Archived evaluation code differs from frozen Plan',
  );
  return harnessRoot;
}

async function codePath(name, harnessRoot = root) {
  assert.ok(
    typeof name === 'string' && /^(?:[\w-]+\/)*[\w-]+\.mjs$/.test(name),
    'Expected a script path relative to evals/cases',
  );
  const casesRoot = join(harnessRoot, '../cases');
  const file = join(casesRoot, name);
  assert.equal(
    await realpath(file),
    join(await realpath(casesRoot), name),
    'Script escaped the evaluation root',
  );
  return file;
}

async function hhBuild(setup, modelOverride) {
  const setupBuild = await readJson(join(setup, 'build.json'));
  const productRoot = await realpath(setupBuild.productRoot);
  assert.equal(setupBuild.runtimeMode, 'real-hh');
  assert.equal(setupBuild.runtimeProfileId, 'codex');
  assertEvalModel(setupBuild.decisionModelId);
  assert.equal(setupBuild.decisionProviderId, 'eval-codex-cli');
  const build =
    modelOverride === undefined
      ? setupBuild
      : { ...setupBuild, decisionModelId: assertEvalModel(modelOverride) };
  await assertBuiltPermissionsProfile(productRoot);
  const identity = await productIdentity(productRoot);
  assert.equal(identity.commitSha, build.commitSha);
  assert.equal(identity.coreRevision, build.coreRevision);
  assert.equal(
    identity.artifactSha256,
    build.buildSha256,
    'Setup build digest differs from HH artifacts',
  );
  return {
    build,
    productRoot,
    productIdentity: identity.artifactSha256,
    codex: execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim(),
  };
}

async function validateCase(c, planOptions) {
  assert.ok(validId(c.id) && Number.isSafeInteger(c.revision) && c.revision > 0);
  assert.ok(Array.isArray(c.variants) && c.variants.length > 0);
  assert.equal(new Set(c.variants.map((v) => v.id)).size, c.variants.length);
  assert.ok(
    c.variants.every(
      (v) => validId(v.id) && v.gold && Array.isArray(v.timeline) && v.timeline.length > 0,
    ),
  );
  for (const variant of c.variants) {
    const window = variant.window ?? c.window;
    const due = window.deadlineAfterReceiptMs ?? window.deadlineAfterEmissionMs;
    const seal = window.sealAfterReceiptMs ?? window.sealAfterEmissionMs;
    const wall = window.wallTimeoutMs;
    assert.ok(
      [due, seal, wall].every(Number.isSafeInteger) && 0 < due && due <= seal && seal < wall,
    );
  }
  assert.equal(c.profile, 'codex');
  await codePath(c.testScript);
  await codePath(c.grader);
  const [script, grader] = await Promise.all([load(c.testScript), load(c.grader)]);
  assert.equal(typeof script.prepare, 'function');
  assert.equal(typeof grader.grade, 'function');
  await script.validateCase?.(c, planOptions);
  await grader.validateCase?.(c, planOptions);
  assert.ok(
    grader.requiredChecks.length &&
      new Set(grader.requiredChecks).size === grader.requiredChecks.length,
  );
  return grader.requiredChecks;
}

function validParallel(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= 8;
}
async function makePlan(caseFiles, repeat, setup, maxParallelTrials, modelOverride) {
  assert.ok(validParallel(maxParallelTrials), 'Parallelism must be 1–8');
  assert.ok(caseFiles?.length && Number.isSafeInteger(repeat) && repeat > 0);
  const byId = new Map();
  for (const file of caseFiles) {
    const c = await readNativeDefinition(file);
    const key = c.id + '@' + c.revision;
    if (byId.has(key)) {
      assert.deepEqual(byId.get(key), c, 'Conflicting definitions of one Case revision');
    } else byId.set(key, c);
  }
  const options = { repeat, maxParallelTrials, caseCount: byId.size };
  const slots = [];
  for (const [key, c] of byId) {
    validateCaseMetrics(c.metrics, repeat);
    const requiredChecks = await validateCase(c, options);
    byId.set(key, { ...c, requiredChecks });
    for (const v of c.variants) {
      for (let n = 1; n <= repeat; n++)
        slots.push({
          id: key + '.' + v.id + '.' + n,
          caseKey: key,
          variantId: v.id,
          repeat: n,
        });
    }
  }
  const { build, codex, productIdentity } = await hhBuild(setup, explicitEvalModel(modelOverride));
  return {
    format: 'hh-eval',
    schemaVersion: 4,
    archiveIntegrityVersion: 2,
    caseDefinitions: Object.fromEntries(byId),
    slots,
    build,
    codex,
    productIdentity,
    codeIdentity: await codeIdentity(),
    codeArchive: 'code',
    repeat,
    maxParallelTrials,
  };
}

async function runSlot(out, plan, run, slot, productRoot, harnessRoot) {
  const c = plan.caseDefinitions[slot.caseKey];
  const { gold: ignoredGold, ...variant } = c.variants.find(({ id }) => id === slot.variantId);
  const admission = {
    runId: run.runId,
    slotId: slot.id,
    trialId: randomUUID(),
    planSha256: run.planSha256,
    claimedAt: clock(),
    processToken: randomUUID(),
  };
  const dir = join(out, 'slots', slot.id);
  await mkdir(join(dir, 'evidence'), { recursive: true, mode: 0o700 });
  await writeJson(join(dir, 'admitted.json'), admission);
  const input = join(dir, 'input.json');
  await writeJson(input, {
    admission,
    variant,
    fixture: variant.fixture ?? c.fixture,
    window: variant.window ?? c.window,
    environment: c.environment,
    profile: c.profile,
    model: plan.build.decisionModelId,
    script: await codePath(c.testScript, harnessRoot),
    productRoot,
  });

  const child = spawn(
    process.execPath,
    [
      '--import',
      join(productRoot, 'scripts/dev/distribution.mjs'),
      join(harnessRoot, 'trial.mjs'),
      input,
      String(process.pid),
      admission.processToken,
    ],
    {
      cwd: productRoot,
      env: {
        ...publicEvalEnvironment(productRoot),
        HH_EVAL_MODEL: plan.build.decisionModelId,
      },
      detached: true,
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  let exit;
  const stopped = new Promise((done) => {
    child.once('error', (error) => done((exit = { error: error.message })));
    child.once('exit', (code, signal) => done((exit = { code, signal })));
  });
  let interruption;
  let cleaned = true;
  const deadline = Date.parse(admission.claimedAt) + (variant.window ?? c.window).wallTimeoutMs;
  try {
    let ready;
    while (!exit && Date.now() < Math.min(deadline, Date.parse(admission.claimedAt) + 10_000)) {
      ready = await optionalJson(join(dir, 'ready.json'));
      if (ready) break;
      await delay(30);
    }
    assert.ok(ready, 'Trial exited or timed out before handshake');
    assert.deepEqual(ready, {
      admission,
      pid: child.pid,
      parentPid: process.pid,
    });
    const identity = processIdentity(child.pid);
    assert.ok(
      identity &&
        identity.group === child.pid &&
        identity.command.endsWith(' ' + admission.processToken),
      'Cannot verify Trial process ownership',
    );
    await writeJson(join(dir, 'ownership.json'), {
      admission,
      process: identity,
    });
    await writeJson(join(dir, 'release.json'), ready);
    while (!exit && Date.now() < deadline)
      await delay(Math.min(150, Math.max(0, deadline - Date.now())));
    if (!exit) interruption = 'Trial wall timeout';
  } catch (error) {
    interruption = error.message;
  } finally {
    if (child.pid) cleaned = await reclaim(child.pid);
    if (cleaned) await stopped;
  }
  const endedAt = clock();
  const result = await optionalJson(join(dir, 'result.json'));
  const terminal = {
    admission,
    endedAt,
    exit,
    cleaned,
    interruption,
    status:
      exit?.code === 0 &&
      cleaned &&
      !interruption &&
      result &&
      digest(result.admission) === digest(admission)
        ? 'completed'
        : 'interrupted',
  };
  if (cleaned)
    await rm(trialCodexHome(admission.trialId), {
      recursive: true,
      force: true,
    });
  await writeJson(join(dir, 'trial.json'), terminal);
  return cleaned;
}

async function verifyFinalBuild(productRoot, plan, source) {
  let identity;
  try {
    assert.ok(productRoot, 'Archived Run has no recorded product root');
    identity = await productIdentity(productRoot);
  } catch (error) {
    return {
      finalProductIdentity: null,
      buildVerificationSource: source,
      buildVerificationError: error.message,
      buildVerificationRetryable: Boolean(source === 'recovery' && productRoot),
    };
  }
  const matches =
    identity.commitSha === plan.build.commitSha && identity.artifactSha256 === plan.productIdentity;
  return {
    finalProductIdentity: matches ? identity.artifactSha256 : null,
    buildVerificationSource: source,
    buildVerificationError: matches ? undefined : 'Product build changed during the Run',
    buildVerificationRetryable: undefined,
  };
}

async function missingAdmissionIssue(dir) {
  const files = await readdir(dir).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const remaining = [
    'trial.json',
    'result.json',
    'ownership.json',
    'release.json',
    'ready.json',
    'input.json',
  ].find((name) => files.includes(name));
  if (remaining)
    return `Missing admission record admitted.json while ${remaining} still exists; archive is incomplete`;
  if (files.includes('evidence') && (await readdir(join(dir, 'evidence'))).length)
    return 'Missing admission record admitted.json while evidence files still exist; archive is incomplete';
}

async function readSlot(out, plan, run, slot, harnessRoot, recovered) {
  const c = plan.caseDefinitions[slot.caseKey];
  const variant = c.variants.find(({ id }) => id === slot.variantId);
  const dir = join(out, 'slots', slot.id);
  let admission, actual, result, diagnostic;
  let observations = [];
  const archiveIssues = [];
  const readPiece = async (name, reader) => {
    try {
      return await reader();
    } catch (error) {
      archiveIssues.push(name + ' archive is corrupted or unreadable: ' + error.message);
      return null;
    }
  };
  try {
    admission = await optionalJson(join(dir, 'admitted.json'));
    if (!admission) {
      const issue = await missingAdmissionIssue(dir);
      if (issue) throw new Error(issue);
      return {
        slotId: slot.id,
        verdict: 'not_executed',
        reason:
          run.permissionPreflight && run.permissionPreflight.verdict !== 'pass'
            ? 'Native permission preflight failed'
            : 'Planned slot was not admitted',
        checks: [],
      };
    }
    assert.equal(admission.runId, run.runId);
    assert.equal(admission.planSha256, run.planSha256);
    assert.equal(admission.slotId, slot.id);
    const readBound = async (name) => {
      const record = await optionalJson(join(dir, name));
      if (record) assert.deepEqual(record.admission, admission);
      return record;
    };
    if (recovered)
      actual = await readPiece('recovery terminal trial-recovery.json', () =>
        readBound('trial-recovery.json'),
      );
    actual ??= await readPiece('trial terminal trial.json', () => readBound('trial.json'));
    result = await readPiece('result.json', () => readBound('result.json'));
    const artifacts = {};
    const names = await readPiece('evidence/', () => readdir(join(dir, 'evidence')));
    for (const name of (names ?? []).filter((file) => file.endsWith('.json')).sort()) {
      const evidence = await readPiece('evidence/' + name, async () => {
        const record = await readJson(join(dir, 'evidence', name));
        assert.deepEqual(record.admission, admission);
        return record;
      });
      if (evidence) artifacts[name] = evidence.value;
    }
    const grader = await load(c.grader, harnessRoot);
    observations = await grader.grade({
      admission,
      definition: c,
      variant,
      artifacts,
      gold: variant.gold,
      closedAt: actual?.endedAt ?? run.finishedAt,
    });
  } catch (error) {
    diagnostic = error.message;
  }
  const archiveIssue = archiveIssues.join('；') || undefined;
  const checks = c.requiredChecks.map((id) => {
    const check = observations.find((value) => value.id === id);
    return check
      ? {
          ...check,
          refs: check.refs.map(({ path, pointer }) => ({
            path: 'evidence/' + path,
            pointer: '/value' + pointer,
          })),
        }
      : {
          id,
          verdict: 'unknown',
          reason: diagnostic ?? 'Missing required evidence for this trial',
          refs: [],
        };
  });
  const buildVerified =
    typeof run.finalProductIdentity === 'string' &&
    run.finalProductIdentity === plan.productIdentity;
  const verdict = slotVerdict(checks, actual, result, variant.window ?? c.window, buildVerified);
  const reason =
    verdict === 'unknown'
      ? (archiveIssue ??
        diagnostic ??
        (checks.every((check) => check.verdict === 'pass')
          ? (actual?.interruption ??
            (buildVerified
              ? 'Trial window closure or cleanup evidence is incomplete'
              : 'Post-run product build identity was not verified'))
          : undefined))
      : undefined;
  return {
    slotId: slot.id,
    trialId: admission?.trialId,
    execution: actual?.status ?? (admission && !archiveIssue ? 'interrupted' : 'unknown'),
    cleaned: actual?.cleaned ?? null,
    claimedAt: admission?.claimedAt ?? null,
    endedAt: actual?.endedAt ?? null,
    observationWindow: result?.window ?? null,
    interruption: actual?.interruption ?? null,
    ...(archiveIssue && { archiveIssue }),
    verdict,
    reason,
    checks,
  };
}

async function score(out, recovery = null) {
  const plan = await readJson(join(out, 'run-plan.json'));
  const originalRun = await readJson(join(out, 'run.json'));
  const recoveredRun = recovery && (await optionalJson(join(out, 'run-recovery.json')));
  const run = recoveredRun ?? originalRun;
  assert.equal(run.runId, originalRun.runId);
  assert.equal(run.planSha256, digest(plan));
  assert.equal(plan.schemaVersion, 4);
  if (originalRun.permissionPreflight) {
    const bytes = await readFile(join(out, 'native-permission-preflight.json'));
    assert.equal(hashBytes(bytes), originalRun.permissionPreflight.sha256);
    assert.equal(JSON.parse(bytes).verdict, originalRun.permissionPreflight.verdict);
  }
  const harnessRoot = await archivedCode(out, plan);
  assert.equal(
    plan.codeIdentity,
    await codeIdentity(harnessRoot),
    'Evaluation code differs from frozen Plan',
  );
  const slots = await Promise.all(
    plan.slots.map((slot) => readSlot(out, plan, run, slot, harnessRoot, !!recovery)),
  );
  return buildReport(plan, run, slots, recovery);
}

const {
  positionals: [command],
  values,
} = parseArgs({
  allowPositionals: true,
  options: {
    case: { type: 'string', multiple: true },
    setup: { type: 'string' },
    out: { type: 'string' },
    plan: { type: 'string' },
    parallel: { type: 'string' },
    repeat: { type: 'string' },
    model: { type: 'string' },
  },
});
assert.ok(values.out, 'Supply --out');
const out = resolve(values.out);
if (command === 'plan') {
  await writeJson(
    out,
    await makePlan(
      values.case,
      Number(values.repeat ?? 1),
      resolve(values.setup),
      Number(values.parallel ?? 1),
      values.model,
    ),
  );
} else if (command === 'run') {
  const plan = await readJson(resolve(values.plan));
  assert.equal(plan.schemaVersion, 4);
  const frozen = await makePlanFromFrozen(plan, resolve(values.setup), values.model);
  await mkdir(out, { mode: 0o700 });
  const harnessRoot = await freezeCode(out, plan);
  await writeJson(join(out, 'run-plan.json'), plan);
  const owner = processIdentity(process.pid);
  assert.ok(owner, 'Runner process ownership is unavailable');
  const startedAt = clock();
  const permissionPath = join(out, 'native-permission-preflight.json');
  const permission = await runPermissionGate(frozen.productRoot, permissionPath).catch(
    async (error) => {
      const result = { verdict: 'unknown', reason: error.message };
      await writeJson(permissionPath, result);
      return result;
    },
  );
  const run = {
    permissionPreflight: {
      verdict: permission.verdict,
      sha256: hashBytes(await readFile(permissionPath)),
    },
    runId: randomUUID(),
    archiveIntegrityVersion: 2,
    planSha256: digest(plan),
    startedAt,
    reportDate: localReportDate(new Date(startedAt)),
    productRoot: frozen.productRoot,
    owner,
  };
  await writeJson(join(out, 'run.json'), run);
  if (permission.verdict === 'pass') {
    await schedule(plan.slots, {
      parallel: plan.maxParallelTrials,
      execute: (slot) => runSlot(out, plan, run, slot, frozen.productRoot, harnessRoot),
      onError: (slot, error) =>
        writeJson(join(out, 'slots', slot.id, 'runner-error.json'), { message: error.message }),
    });
  }
  const build = await verifyFinalBuild(frozen.productRoot, plan, 'run');
  await writeJson(join(out, 'run.json'), { ...run, finishedAt: clock(), ...build });
  const result = await score(out);
  await saveReport(out, result);
  await saveIndependentIntegrity(out, result);
  console.log(jsonBytes(result));
  if (result.counts.pass !== result.planned) process.exitCode = 1;
} else if (command === 'score') {
  assert.equal(values.model, undefined, '--model is only valid for plan or run');
  const plan = await readJson(join(out, 'run-plan.json'));
  const run = await readJson(join(out, 'run.json'));
  assert.equal(run.planSha256, digest(plan));
  const harnessRoot = await archivedCode(out, plan);
  const report =
    resolve(harnessRoot) === resolve(root)
      ? await score(out)
      : JSON.parse(
          execFileSync(process.execPath, [join(harnessRoot, 'eval.mjs'), 'score', '--out', out], {
            encoding: 'utf8',
            maxBuffer: 32 * 1024 * 1024,
          }),
        );
  await verifyIndependentIntegrity(out, plan, run, report, { replay: false });
  console.log(jsonBytes(report));
} else if (command === 'recover') {
  assert.equal(values.model, undefined, '--model is only valid for plan or run');
  const result = await recoverRun(out);
  console.log(jsonBytes(result.report));
  if (result.blocked) process.exitCode = 1;
} else {
  throw new Error('Use plan, run, score, or recover');
}

async function makePlanFromFrozen(plan, setup, modelOverride) {
  assert.equal(plan.format, 'hh-eval');
  assert.equal(plan.codeArchive, 'code');
  assert.equal(plan.archiveIntegrityVersion, 2, 'Plan must declare the current archive protocol');
  assert.ok(validParallel(plan.maxParallelTrials));
  assert.ok(Number.isSafeInteger(plan.repeat) && plan.repeat > 0);
  assert.equal(plan.codeIdentity, await codeIdentity());
  const definitions = Object.entries(plan.caseDefinitions);
  const options = {
    repeat: plan.repeat,
    maxParallelTrials: plan.maxParallelTrials,
    caseCount: definitions.length,
  };
  const expected = [];
  for (const [key, c] of definitions) {
    assert.equal(key, c.id + '@' + c.revision);
    validateCaseMetrics(c.metrics, plan.repeat);
    assert.deepEqual(await validateCase(c, options), c.requiredChecks);
    for (const v of c.variants)
      for (let n = 1; n <= plan.repeat; n++)
        expected.push({
          id: key + '.' + v.id + '.' + n,
          caseKey: key,
          variantId: v.id,
          repeat: n,
        });
  }
  assert.ok(expected.length);
  assert.deepEqual(plan.slots, expected, 'Plan does not contain every required slot');
  assertEvalModel(plan.build?.decisionModelId);
  const requestedModel = explicitEvalModel(modelOverride);
  if (requestedModel !== undefined)
    assert.equal(
      requestedModel,
      plan.build.decisionModelId,
      'Requested evaluation model differs from frozen Plan',
    );
  const hh = await hhBuild(setup, plan.build.decisionModelId);
  assert.deepEqual(hh.build, plan.build);
  assert.equal(hh.codex, plan.codex);
  assert.equal(hh.productIdentity, plan.productIdentity);
  return hh;
}

async function recoverRun(out) {
  const lock = join(out, 'recover.lock');
  await mkdir(lock, { mode: 0o700 }); // An interrupted recovery keeps its lock for inspection.
  try {
    const plan = await readJson(join(out, 'run-plan.json'));
    const originalRun = await readJson(join(out, 'run.json'));
    const run = (await optionalJson(join(out, 'run-recovery.json'))) ?? originalRun;
    assert.equal(run.runId, originalRun.runId);
    assert.equal(run.planSha256, digest(plan));
    assert.equal(plan.codeIdentity, await codeIdentity(await archivedCode(out, plan)));
    assert.ok(run.owner, 'Run has no recoverable ownership record');
    assert.notDeepEqual(processIdentity(run.owner.pid), run.owner, 'Runner still owns this Run');
    const slots = [];
    for (const slot of plan.slots) {
      const dir = join(out, 'slots', slot.id);
      try {
        const admission = await optionalJson(join(dir, 'admitted.json'));
        const terminal =
          (await optionalJson(join(dir, 'trial-recovery.json'))) ??
          (await optionalJson(join(dir, 'trial.json')));
        if (!admission) {
          const reason = await missingAdmissionIssue(dir);
          if (reason) {
            const record = terminal?.admission;
            assert.ok(
              terminal?.cleaned &&
                record?.runId === run.runId &&
                record.planSha256 === run.planSha256 &&
                record.slotId === slot.id,
              reason + '; could not verify process cleanup',
            );
            slots.push({ slotId: slot.id, state: 'unknown', reason });
          } else slots.push({ slotId: slot.id, state: 'not_executed' });
          continue;
        }
        assert.deepEqual(
          [admission.runId, admission.slotId, admission.planSha256],
          [run.runId, slot.id, run.planSha256],
        );
        if (terminal) assert.deepEqual(terminal.admission, admission);
        if (terminal?.cleaned) {
          slots.push({ slotId: slot.id, state: terminal.status });
          continue;
        }
        const release = await optionalJson(join(dir, 'release.json'));
        const ownership = await optionalJson(join(dir, 'ownership.json'));
        if (release) {
          assert.deepEqual(release.admission, admission);
          assert.equal(release.pid, ownership?.process.pid);
        }
        if (ownership) {
          assert.deepEqual(ownership.admission, admission);
          assert.ok(
            await recoverOwnedGroup(ownership.process, admission.processToken),
            'Trial group remained live',
          );
        } else {
          const ready = await optionalJson(join(dir, 'ready.json'));
          if (ready) {
            assert.deepEqual(ready.admission, admission);
            // Child cannot start product before release. It notices a dead parent and exits.
            for (let i = 0; i < 30 && groupExists(ready.pid); i++) await delay(50);
            assert.ok(!groupExists(ready.pid), 'Unreleased Trial identity requires inspection');
          }
        }
        await rm(trialCodexHome(admission.trialId), {
          recursive: true,
          force: true,
        });
        await writeJson(join(dir, 'trial-recovery.json'), {
          admission,
          endedAt: clock(),
          status: 'interrupted',
          cleaned: true,
          interruption: 'Runner exited',
        });
        slots.push({ slotId: slot.id, state: 'recovered' });
      } catch (error) {
        slots.push({
          slotId: slot.id,
          state: 'blocked',
          reason: error.message,
        });
      }
    }
    const blocked = slots.some(({ state }) => state === 'blocked');
    const recoveredAt = clock();
    if (
      !blocked &&
      (!Object.hasOwn(run, 'finalProductIdentity') || run.buildVerificationRetryable === true)
    ) {
      await writeJson(join(out, 'run-recovery.json'), {
        ...run,
        ...(await verifyFinalBuild(run.productRoot, plan, 'recovery')),
      });
    }
    const recovery = { recoveredAt, resumed: false, slots };
    const report = await score(out, recovery);
    await saveReport(out, report);
    return { blocked, report };
  } finally {
    await rm(lock, { recursive: true });
  }
}
