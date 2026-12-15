import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { startHarnessRuntime } from './product-runtime.mjs';
import { createHHAdapter } from './hh-adapter.mjs';

import { goalTaskTools } from './trial-contract.mjs';

const session = {
  toolNames: [],
  systemPrompt:
    'This is an isolated synthetic message evaluation. Give one brief conclusion based only on the current task and synthetic input. Do not call any tools or external services.',
};

// Case data supplies the prompt. The harness owns tool grants and isolation.
export function sessionPolicy(kind, fixture) {
  const handoff = kind === 'webhook' && fixture?.kind === 'handoff';
  const probe = kind === 'visibility';
  let main = session;
  let goal = session;
  if (probe) {
    main = goal = { toolNames: ['tasks_list', 'tasks_get'], systemPrompt: fixture.prompts.probe };
  } else if (handoff) {
    main = {
      toolNames: ['events_search', 'tasks_list', 'tasks_get', 'request_output'],
      systemPrompt: fixture.prompts.main,
    };
    goal = {
      toolNames: ['tasks_list', 'tasks_get', 'tasks_edit', 'goals_notify'],
      systemPrompt: fixture.prompts.goal,
    };
  } else if (kind === 'goal-task') goal = { toolNames: [...goalTaskTools, 'skill'] };
  return {
    sessions: { main, goal },
    standardShell: probe || handoff,
    lowReasoning: probe || handoff || kind === 'goal-task',
  };
}

export async function openTrialEnvironment(
  { kind, trial, window, fixture, model, productRoot, codexHome, slotDir },
  start = startHarnessRuntime,
) {
  const directory = join(slotDir, 'product');
  await mkdir(directory, { mode: 0o700 });
  const clock = createTrialClock(trial, window);
  const environment = { directory, clock, codexHome, model };
  const calls = [];
  const requests = new Set();
  const policy = sessionPolicy(kind, fixture);
  const runtime = await start({
    trialId: trial.admission.trialId,
    environment,
    productRoot,
    calls,
    userProfile: fixture?.userProfile ?? '',
    ...policy,
    selectRequest: (id) => requests.has(id),
  });
  // Visibility needs the native transcript flushed before capture completes.
  let closing;
  const close = () => (closing ??= Promise.resolve().then(() => runtime.close()));
  const adapter = createHHAdapter(runtime, {
    calls,
    watchRequest: (id) => requests.add(id),
    flushSessions: close,
  });
  return { environment: kind === 'visibility' ? environment : { clock }, adapter, close };
}

export function createTrialClock(trial, spec) {
  const claimedAt = Date.parse(trial.admission.claimedAt);
  const wallDeadline = claimedAt + spec.wallTimeoutMs;
  const [deadlineMs, sealMs] =
    'deadlineAfterEmissionMs' in spec
      ? [spec.deadlineAfterEmissionMs, spec.sealAfterEmissionMs]
      : [spec.deadlineAfterReceiptMs, spec.sealAfterReceiptMs];
  function remaining() {
    const value = wallDeadline - Date.now();
    assert.ok(value > 0, 'Trial exceeded the frozen wall timeout');
    return value;
  }
  return {
    wallDeadline,
    remaining,
    assertReady() {
      assert.ok(
        sealMs < remaining(),
        'Fixture setup left insufficient time for the observation window',
      );
    },
    anchor(at) {
      assert.ok(at >= claimedAt && at <= Date.now(), 'Invalid observation anchor');
      assert.ok(
        at + sealMs < wallDeadline,
        'The observation window exceeds the trial wall timeout',
      );
      trial.window = {
        t0: new Date(at).toISOString(),
        deadlineAt: new Date(at + deadlineMs).toISOString(),
        sealAt: new Date(at + sealMs).toISOString(),
      };
    },
    async waitUntil(at) {
      assert.ok(at < wallDeadline, 'Requested time exceeds the trial wall timeout');
      while (Date.now() < at) {
        await delay(Math.min(at - Date.now(), remaining(), 60_000));
      }
      remaining();
    },
  };
}
