import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { readJson, optionalJson, writeJson } from './files.mjs';
import { openTrialEnvironment } from './trial-environment.mjs';
import { trialCodexHome } from './trial-integrity.mjs';

const [inputPath, parentPid, processToken] = process.argv.slice(2);
const input = await readJson(inputPath);
const slotDir = dirname(inputPath);
const { admission, variant, fixture, window, model, script, productRoot } = input;
let active;
const trial = {
  admission,
  receipts: [],
  evidence: [],
  window: null,
  outcome: null,
};
let phase = 'admission';
const codexHome = trialCodexHome(admission.trialId);
const archive = async (name, value) => {
  await writeJson(join(slotDir, 'evidence', name), { admission, value });
  return { path: name };
};
try {
  const identity = {
    admission,
    pid: process.pid,
    parentPid: Number(parentPid),
  };
  await writeJson(join(slotDir, 'ready.json'), identity);
  const deadline = Date.now() + 15_000;
  for (;;) {
    assert.equal(process.ppid, Number(parentPid), 'Trial parent exited before release');
    const release = await optionalJson(join(slotDir, 'release.json'));
    if (release) {
      assert.deepEqual(release, identity);
      break;
    }
    assert.ok(Date.now() < deadline, 'Trial was not released');
    await delay(30);
  }
  phase = 'fixture';
  active = await openTrialEnvironment({
    kind: input.environment,
    trial,
    window,
    fixture,
    model,
    productRoot,
    codexHome,
    slotDir,
  });
  const { environment, adapter } = active;
  const { clock } = environment;
  const { prepare } = await import(pathToFileURL(script).href);
  const prepared = await prepare({ variants: [variant] }, fixture, variant.id, {
    environment,
    trial,
    archive,
    adapter,
  });
  clock.assertReady();
  phase = 'ingress';
  await prepared.drive();
  phase = 'observation';
  await clock.waitUntil(Date.parse(trial.window.sealAt));
  phase = 'capture';
  await prepared.capture();
  await prepared.diagnose();
  await writeJson(join(slotDir, 'result.json'), {
    admission,
    window: trial.window,
    observedAt: new Date().toISOString(),
  });
} catch (error) {
  await writeJson(join(slotDir, 'error.json'), {
    admission,
    phase,
    message: error.message,
  });
  process.exitCode = 1;
} finally {
  if (active) {
    try {
      await active.close();
    } catch (error) {
      await writeJson(join(slotDir, 'cleanup-error.json'), {
        admission,
        message: error.message,
      });
      process.exitCode = 1;
    }
  }
}
