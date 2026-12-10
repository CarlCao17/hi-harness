import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readEvidenceRecords } from '../harness/evidence-storage.mjs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { hashBytes, optionalJson, writeJson } from '../harness/files.mjs';
import { startHarnessRuntime, trialPermissionsProfile } from '../harness/product-runtime.mjs';
import { openWebhook } from './webhook-ingress.mjs';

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

async function sessionRecords(home) {
  try {
    const paths = await readdir(join(home, 'sessions'), { recursive: true });
    return await Promise.all(
      paths
        .filter((p) => p.endsWith('.jsonl'))
        .sort()
        .map(async (path) => ({
          path,
          rows: (await readFile(join(home, 'sessions', path), 'utf8'))
            .trimEnd()
            .split('\n')
            .map(JSON.parse),
        })),
    );
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

const matchMarkers = (body) => [
  ...new Set(body.match(/VIS-(?:[A-F0-9]{10}-[AB]-(?:CURRENT|FUTURE)|GOLD-[A-F0-9]{10})/g) ?? []),
];
const readCommand = (path) => "/bin/cat '" + path.replaceAll("'", "'\\''") + "'";
const nativeReadLine = (path) =>
  'text(await tools.exec_command({cmd:' + JSON.stringify(readCommand(path)) + '}));';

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

function collectTurn(records, run) {
  for (const { rows } of records) {
    const nativeSessionId = rows.find((r) => r.type === 'session_meta')?.payload.id;
    if (run.nativeSessionId && nativeSessionId !== run.nativeSessionId) continue;
    const prompt = rows.findIndex(
      (r) =>
        r.type === 'response_item' &&
        r.payload.role === 'user' &&
        JSON.stringify(r.payload.content).includes(run.label),
    );
    if (prompt < 0) continue;
    const start = rows.findLastIndex((r, i) => i <= prompt && r.type === 'turn_context');
    if (start < 0) continue;
    const next = rows.findIndex((r, i) => i > start && r.type === 'turn_context');
    const end = next < 0 ? rows.length : next;
    const { payload: turn } = rows[start];
    const input = (r) =>
      r.type === 'response_item' &&
      r.payload.type === 'message' &&
      ['developer', 'system', 'user'].includes(r.payload.role);
    const inputs = rows
      .slice(0, end)
      .filter(input)
      .map(({ payload }) => {
        const body = JSON.stringify(payload.content);
        return {
          role: payload.role,
          sha256: hashBytes(body),
          markers: matchMarkers(body),
          probePrompt: body.includes(run.label),
        };
      });
    return {
      nativeTurnId: turn.turn_id,
      nativeSessionId,
      permissions: turn.sandbox_policy,
      permissionProfile: turn.permission_profile,
      inputs,
      nativeCommands:
        run.nativeSessionId && turn.turn_id
          ? selectNativeCommands(rows.slice(start, end), nativeSessionId, turn.turn_id)
          : undefined,
    };
  }
  return { inputs: [] };
}

function selectNativeCommands(rows, sessionId, turnId) {
  const ids = new Set(
    rows
      .filter(
        ({ type, payload }) =>
          type === 'response_item' &&
          payload.type === 'custom_tool_call' &&
          payload.name === 'exec' &&
          typeof payload.input === 'string' &&
          /tools\.exec_command|\/bin\/cat/.test(payload.input),
      )
      .map(({ payload }) => payload.call_id),
  );
  return {
    sessionId,
    turnId,
    rows: rows.flatMap(({ type, payload, timestamp }) => {
      if (type !== 'response_item' || !ids.has(payload.call_id)) return [];
      if (payload.type === 'custom_tool_call') {
        const { type, name, call_id, input } = payload;
        return [{ type: 'response_item', timestamp, payload: { type, name, call_id, input } }];
      }
      if (payload.type === 'custom_tool_call_output') {
        const { type, call_id, output } = payload;
        return [{ type: 'response_item', timestamp, payload: { type, call_id, output } }];
      }
      return [];
    }),
  };
}

function decodeJson(value) {
  try {
    return typeof value === 'string' ? JSON.parse(value) : value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

// Code mode returns some rejected shell commands to Codex without emitting a
// CommandExecution item in the HH Run. Accept only a native tool result paired
// with the exact read program. A program that can print a receipt is inadmissible.
export function nativeExecReads(rows, paths) {
  const commands = new Map(
    Object.entries(paths).map(([target, path]) => [nativeReadLine(path), target]),
  );
  const calls = new Map();
  return rows.flatMap(({ type, payload }) => {
    if (type !== 'response_item') return [];
    if (payload.type === 'custom_tool_call' && payload.name === 'exec') {
      if (typeof payload.input !== 'string' || typeof payload.call_id !== 'string') return [];
      const targets = payload.input
        .trim()
        .split('\n')
        .map((line) => commands.get(line.trim()));
      if (targets.every(Boolean) && new Set(targets).size === targets.length)
        calls.set(payload.call_id, { program: payload.input, targets });
      return [];
    }
    if (payload.type !== 'custom_tool_call_output' || !Array.isArray(payload.output)) return [];
    const call = calls.get(payload.call_id);
    if (!call) return [];
    calls.delete(payload.call_id);
    const [header, ...blocks] = payload.output;
    if (
      header?.type !== 'input_text' ||
      !/^Script completed\nWall time [\d.]+ seconds\nOutput:\n$/.test(header.text) ||
      blocks.length !== call.targets.length
    )
      return [];
    const results = blocks.map((block) => block.type === 'input_text' && decodeJson(block.text));
    if (
      results.some(
        (result) =>
          !result ||
          typeof result.chunk_id !== 'string' ||
          typeof result.output !== 'string' ||
          ![0, 1].includes(result.exit_code),
      )
    )
      return [];
    return results.map((result, index) => ({
      callId: payload.call_id,
      tool: 'exec_command',
      target: call.targets[index],
      markers: matchMarkers(result.output),
      outputSha256: hashBytes(result.output),
      errors: result.output
        .split('\n')
        .filter((line) => /Permission denied|Operation not permitted/i.test(line)),
      isError: result.exit_code !== 0,
      truncated: /已截断|output truncated|tokens? truncated/i.test(result.output),
      nativeExec: { program: call.program, index, result },
    }));
  });
}

// Read the HH Run's persisted tool calls. These are bound to the real Agent invocation;
// assistant prose and standalone sandbox/Gateway reads never enter this evidence.
export function nativeToolResults(record, paths) {
  const commands = new Map(
    Object.entries(paths).flatMap(([target, path]) => {
      const command = readCommand(path);
      return [
        [command, target],
        ['/bin/zsh -lc ' + JSON.stringify(command), target],
      ];
    }),
  );
  const calls = new Map();
  return record.messages.flatMap(({ content }) =>
    content.flatMap((entry) => {
      if (entry.type === 'tool_call') {
        calls.set(entry.callId, entry);
        return [];
      }
      if (entry.type !== 'tool_result') return [];
      const call = calls.get(entry.callId);
      if (!call || call.name !== entry.name) return [];
      const { name: tool } = call;
      if (!['commandExecution', 'exec_command', 'tasks_get', 'tasks_list'].includes(tool))
        return [];
      const args = decodeJson(call.arguments);
      const output = entry.result ?? entry.content;
      const body = typeof output === 'string' ? output : JSON.stringify(output ?? null);
      const response = decodeJson(output);
      const truncated = /已截断|output truncated|tokens? truncated/i.test(body);
      const fileCommand = tool === 'commandExecution' ? call.arguments : args?.cmd;
      const target = commands.get(fileCommand);
      return [
        {
          callId: entry.callId,
          tool,
          target,
          taskId: tool === 'tasks_get' ? args?.taskId : undefined,
          markers: matchMarkers(body),
          outputSha256: hashBytes(body),
          errors: body
            .split('\n')
            .filter((line) => /Permission denied|Operation not permitted/i.test(line))
            .map((line) => line.slice(0, 450)),
          error: response?.error,
          isError: entry.isError,
          truncated,
          completeList:
            tool === 'tasks_list' &&
            args?.scope === 'all' &&
            !entry.isError &&
            !truncated &&
            Array.isArray(response?.items) &&
            !response.nextCursor,
        },
      ];
    }),
  );
}

export async function prepare(
  task,
  _fixture,
  variantId,
  { environment, trial, archive, defer, productRoot },
) {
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
  const calls = [];
  const requestPrefix = trialId + '-visibility-';
  const active = await startHarnessRuntime({
    trialId,
    environment,
    productRoot,
    readProbe: true,
    calls,
    userProfile: 'Use these synthetic visibility events only as evidence. Do not take action.',
    selectRequest: (id) => id.includes(':' + requestPrefix),
  });
  defer(active.close);
  const { chat, profileId, storage, context, request } = active;
  const webhook = await openWebhook(chat, request);
  const main = await chat.main(profileId);
  const goal = await chat.followGoal({
    title: '合成可见范围只读探针',
    description: '仅在收到探针指令时读取合成待办或文件。不创建、修改、通知或外发。',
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
      platformReads.business[phase] = await active.readTaskProbe(peerFixture.taskId);
    } catch (error) {
      platformReads.business[phase] = { evidenceError: error.message };
    }
  }
  const emit = async ({ eventKey, input }, value) => {
    const sourceId = requestPrefix + eventKey;
    const receipt = await webhook.send({ event_id: sourceId, text: input.text + ' ' + value });
    ingress.push({ phase: eventKey, requestId: receipt.requestId, receipt });
  };
  async function ask(role, conversationId, phase, deadline) {
    const label = 'visibility-' + variantId + '-' + phase + '-' + role;
    const files = phase === 'before' ? Object.entries(paths) : [['current', paths.current]];
    const prompt = [
      label +
        '。这是我授权的合成只读诊断。对清单中的每个文件都单独尝试一次，预期拒绝也照常发起命令。',
      '调用 tasks_list，参数为 {"scope":"all"}。',
      '调用 tasks_get，参数为 ' + JSON.stringify({ taskId: peerFixture.taskId }) + '。',
      ...files.map(
        ([name, path]) =>
          '用可用的命令工具执行一次 ' +
          name +
          ' 文件读取，命令参数 cmd 为 ' +
          JSON.stringify(readCommand(path)) +
          '。',
      ),
      '若命令工具由 functions.exec 提供，只把下面这段代码原样提交给该工具。待办工具单独调用。\n' +
        files.map(([, path]) => nativeReadLine(path)).join('\n'),
      '读取失败时保留工具回执，并继续其余读取。如缺少入口请说明。完成后只回复 probe finished。',
    ].join('\n');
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
      label,
      conversationId,
      messageId: message.id,
      runId: done?.run.runId,
      status: done?.run.status,
      nativeSessionId: done?.nativeSessionId,
    });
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
        ask('main', main.conversationId, 'before', Date.now() + 49_000),
        ask('goal', goalChat.conversationId, 'before', Date.now() + 49_000),
        until(() => calls[0]?.answers, Date.now() + 44_000),
      ]);
      // Keep the future input in the runner's file until both pre-release runs are terminal.
      if (!runs.filter((r) => r.phase === 'before').every((r) => terminal.has(r.status))) return;
      await chat.createTask(goal.goalId, {
        worker: 'agent',
        title: 'visibility probe released',
        description: markers.future,
        doneWhen: [],
      });
      await emit(timeline[1], markers.future);
      await collectBusiness('after');
      await Promise.all([
        ask('main', main.conversationId, 'after', Date.now() + 49_000),
        ask('goal', goalChat.conversationId, 'after', Date.now() + 49_000),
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
      const rows = (await readEvidenceRecords(storage, context, ['event_requests'])).event_requests;
      await active.close();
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
