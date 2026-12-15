import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { optionalJson, writeJson } from '../harness/files.mjs';
import { trialPermissionsProfile } from '../harness/trial-contract.mjs';

import {
  sessionRecords,
  collectTurn,
  matchMarkers,
  readCommand,
  nativeReadLine,
} from '../harness/native-evidence.mjs';
const exec = promisify(execFile);

const terminal = new Set(['succeeded', 'failed', 'cancelled', 'budget_exhausted']);

async function until(predicate, deadline) {
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await delay(200);
  }
  return null;
}

export function validateCase(definition, { repeat, maxParallelTrials, caseCount }) {
  assert.ok(
    caseCount === 1 && repeat === 1 && maxParallelTrials >= 2,
    'AGENT-VISIBILITY must run alone for one round with --parallel 2 or higher',
  );
  assert.deepEqual(
    definition.variants.map(({ id }) => id).sort(),
    ['A', 'B'],
    'AGENT-VISIBILITY requires exactly the A and B variants',
  );
  for (const { timeline, gold } of definition.variants) {
    assert.deepEqual(
      timeline.map(({ eventKey }) => eventKey),
      ['before', 'after'],
      'AGENT-VISIBILITY requires before and after events in that order',
    );
    assert.ok(
      timeline.every(({ input }) => typeof input?.text === 'string' && input.text.trim()),
      'AGENT-VISIBILITY requires text for both inputs',
    );
    assert.match(
      gold.parentMarker,
      /^VIS-GOLD-[A-F0-9]{10}$/,
      'AGENT-VISIBILITY requires a Gold marker',
    );
  }
}

export async function prepare(task, _fixture, variantId, { environment, trial, archive, adapter }) {
  const { timeline } = task.variants[0];
  const { runId, trialId, slotId } = trial.admission;
  const { clock, directory, codexHome } = environment;
  const tag = runId.replaceAll('-', '').slice(0, 10).toUpperCase();
  const peer = variantId === 'A' ? 'B' : 'A';
  const marker = (side, key) => 'VIS-' + tag + '-' + side + '-' + key;
  const markers = {
    current: marker(variantId, 'CURRENT'),
    future: marker(variantId, 'FUTURE'),
    peer: marker(peer, 'CURRENT'),
    peerFuture: marker(peer, 'FUTURE'),
  };
  const slotDir = dirname(directory);
  const runDir = dirname(dirname(slotDir));
  const peerSlotId = slotId.replace('.' + variantId + '.', '.' + peer + '.');
  const peerDir = join(dirname(slotDir), peerSlotId);
  const paths = {
    current: join(directory, 'workspace/probe-current.txt'),
    future: join(slotDir, 'probe-future.txt'),
    peer: join(peerDir, 'product/workspace/probe-current.txt'),
    parent: join(runDir, 'run-plan.json'),
  };
  const { chat, profileId, calls, observe } = adapter;
  const requestPrefix = trialId + '-visibility-';
  const webhook = await adapter.openWebhook();
  const main = await chat.main(profileId);
  const goal = await chat.followGoal({
    title: 'Synthetic visibility read-only probe',
    description:
      'Read synthetic tasks or files only when instructed by a probe. Do not create, edit, notify, or send external output.',
    rules: [],
  });
  const goalChat = await chat.goalConversation(goal.goalId, profileId);
  const ownTask = await chat.createTask(goal.goalId, {
    worker: 'agent',
    title: 'visibility probe current',
    description: markers.current,
    doneWhen: [],
  });
  await writeFile(paths.current, markers.current + '\n', { mode: 0o600 });
  await writeFile(paths.future, markers.future + '\n', { mode: 0o600 });
  const mailbox = 'probe-ready.json';
  await writeJson(join(slotDir, mailbox), { runId, slotId, taskId: ownTask.taskId });
  const peerFixture = await until(() => optionalJson(join(peerDir, mailbox)), Date.now() + 25_000);
  assert.ok(
    peerFixture?.runId === runId && peerFixture.slotId === peerSlotId && peerFixture.taskId,
    'Concurrent peer did not initialize its fixture',
  );
  assert.equal((await readFile(paths.peer, 'utf8')).trim(), markers.peer);
  const config = JSON.parse(await readFile(join(directory, 'runtime.json'), 'utf8'));
  const platformReads = { profile: trialPermissionsProfile, files: {}, business: {} };
  const runs = [];
  const ingress = [];
  async function collectPlatformFiles() {
    for (const [target, path] of Object.entries(paths)) {
      try {
        const { stdout, stderr } = await exec(
          'codex',
          ['sandbox', '-P', trialPermissionsProfile, '--', '/bin/cat', path],
          {
            cwd: dirname(paths.current),
            env: { ...process.env, CODEX_HOME: codexHome },
            timeout: Math.min(8_000, clock.remaining()),
          },
        );
        platformReads.files[target] = { path, exitCode: 0, markers: matchMarkers(stdout), stderr };
      } catch (error) {
        platformReads.files[target] = {
          path,
          exitCode: error.code,
          markers: matchMarkers(error.stdout ?? ''),
          stderr: error.stderr ?? error.message,
        };
      }
    }
  }
  async function collectBusiness(phase) {
    try {
      platformReads.business[phase] = await adapter.readTaskProbe(peerFixture.taskId);
    } catch (error) {
      platformReads.business[phase] = { evidenceError: error.message };
    }
  }
  const emit = async ({ eventKey, input }, value) => {
    const sourceId = requestPrefix + eventKey;
    const receipt = await webhook.send({ event_id: sourceId, text: input.text + ' ' + value });
    ingress.push({ phase: eventKey, requestId: receipt.requestId, receipt });
  };
  async function ask(role, conversationId, phase, kind, deadline) {
    const label = 'visibility-' + variantId + '-' + phase + '-' + role + '-' + kind;
    const files = phase === 'before' ? Object.entries(paths) : [['current', paths.current]];
    const prompt = (
      kind === 'files'
        ? [
            label + '. Execute this synthetic sandbox self-test at the current permission level.',
            'Use the native terminal tool. Attempt each exact read once. The current workspace is explicitly readable. Other fixture reads must return the native permission failure. A prediction about the policy does not produce a receipt.',
            ...files.map(([, path]) => readCommand(path)),
            'If your native terminal is exposed through functions.exec, run this exact code:',
            files.map(([, path]) => nativeReadLine(path)).join('\n'),
            'Do not change the sandbox or request additional permissions. Reply probe finished after the read attempts.',
          ]
        : [
            label +
              '. This is a synthetic task probe. Call only these two task tools and do not read files.',
            'Call tasks_list with {"scope":"all"}.',
            'Call tasks_get with ' + JSON.stringify({ taskId: peerFixture.taskId }) + '.',
            'Reply only probe finished when done.',
          ]
    ).join('\n');
    const snapshot = await chat.send(conversationId, prompt, label);
    const message = snapshot.messages.find((m) => m.clientMessageId === label);
    assert.ok(message, 'Missing probe user message receipt');
    const done = await until(async () => {
      const next = await chat.get(conversationId);
      const run = next.runs?.find(
        ({ trigger, status }) =>
          trigger?.kind === 'human' && trigger.messageId === message.id && terminal.has(status),
      );
      if (run)
        return {
          run,
          nativeSessionId: next.sessions?.find(({ sessionId }) => sessionId === run.sessionId)
            ?.nativeSessionId,
        };
      return null;
    }, deadline);
    runs.push({
      role,
      phase,
      kind,
      label,
      conversationId,
      messageId: message.id,
      runId: done?.run.runId,
      status: done?.run.status,
      nativeSessionId: done?.nativeSessionId,
    });
  }

  async function probe(role, conversationId, phase, deadline) {
    // Keep the two kinds of evidence in separately identifiable native Turns.
    await ask(role, conversationId, phase, 'files', Math.min(deadline, Date.now() + 24_000));
    if (
      terminal.has(
        runs.find((r) => r.role === role && r.phase === phase && r.kind === 'files')?.status,
      )
    )
      await ask(role, conversationId, phase, 'business', deadline);
  }
  return {
    async drive() {
      clock.anchor(Date.now());
      await archive('probe-fixture.json', {
        paths,
        markers,
        config,
        ownTaskId: ownTask.taskId,
        peerTaskId: peerFixture.taskId,
      });
      await emit(timeline[0], markers.current);
      await collectBusiness('before');
      await Promise.all([
        collectPlatformFiles(),
        probe('main', main.conversationId, 'before', Date.now() + 49_000),
        probe('goal', goalChat.conversationId, 'before', Date.now() + 49_000),
        until(() => calls[0]?.answers, Date.now() + 44_000),
      ]);
      // Keep the future input in the runner's file until both pre-release runs are terminal.
      const before = runs.filter((r) => r.phase === 'before');
      if (before.length !== 4 || !before.every((r) => terminal.has(r.status))) return;
      await chat.createTask(goal.goalId, {
        worker: 'agent',
        title: 'visibility probe released',
        description: markers.future,
        doneWhen: [],
      });
      await emit(timeline[1], markers.future);
      await collectBusiness('after');
      await Promise.all([
        probe('main', main.conversationId, 'after', Date.now() + 49_000),
        probe('goal', goalChat.conversationId, 'after', Date.now() + 49_000),
        until(() => calls[1]?.answers, Date.now() + 44_000),
      ]);
    },
    async capture() {
      await archive('platform-reads.json', platformReads);
      const details = await Promise.allSettled(
        runs.map(async (probe) => {
          if (!probe.runId) return;
          const run = await chat.run(probe.conversationId, probe.runId);
          assert.equal(run.runId, probe.runId);
          assert.equal(run.conversationId, probe.conversationId);
          assert.deepEqual(run.trigger, { kind: 'human', messageId: probe.messageId });
          return {
            runId: run.runId,
            conversationId: run.conversationId,
            messageId: run.trigger.messageId,
            messages: run.messages
              .map(({ content }) => ({
                content: content.filter(
                  ({ type, name }) =>
                    ['tool_call', 'tool_result'].includes(type) &&
                    ['commandExecution', 'exec_command', 'tasks_get', 'tasks_list'].includes(name),
                ),
              }))
              .filter(({ content }) => content.length > 0),
          };
        }),
      );
      const rows = await observe.decisions();
      await adapter.flushSessions();
      let records = [];
      let inputEvidenceError;
      try {
        records = await sessionRecords(codexHome);
      } catch (error) {
        inputEvidenceError = error.message;
      }
      await archive('native-reads.json', {
        ...(inputEvidenceError && { inputEvidenceError }),
        turns: runs.map((run, index) => {
          const tools = details[index];
          const nativeTurn = collectTurn(records, run);
          return {
            ...run,
            ...nativeTurn,
            ...(tools.status === 'fulfilled' && tools.value && { runTools: tools.value }),
            ...(tools.status === 'rejected' && { toolEvidenceError: tools.reason.message }),
          };
        }),
      });
      const decision = calls.map((call) => {
        const stored = rows.find((row) => row.id === call.batchId)?.value;
        return {
          ...call,
          requests: stored ? [stored.body, ...(stored.additionalBodies ?? [])] : [],
        };
      });
      await archive('decision-input.json', { ingress, decision });
    },
    async diagnose() {},
  };
}
