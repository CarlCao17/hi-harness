import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig, startRuntimeService } from '@hi-harness/runtime-service';

const catalogPath = fileURLToPath(
  new URL('../../distributions/public/dist/plugin-catalog.json', import.meta.url),
);

const syntheticCodexDriverSource = `import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const root = process.argv[2];
let threadCount = 0;
let turnCount = 0;
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const record = (value) =>
  appendFileSync(join(root, 'wire.jsonl'), JSON.stringify({ at: Date.now(), ...value }) + '\\n');
const pending = new Map();

function finish({ threadId, id }, status = 'completed', error) {
  record({ method: 'turn/completed', threadId, id, status, error });
  send({ method: 'turn/completed', params: { threadId, turn: { id, status, error } } });
}

function usage({ threadId, id }, amount) {
  const last = {
    inputTokens: 10,
    cachedInputTokens: 0,
    outputTokens: 1,
    reasoningOutputTokens: 0,
    totalTokens: 11,
  };
  const total = Object.fromEntries(
    Object.entries(last).map(([key, value]) => [key, value * amount]),
  );
  record({ method: 'thread/tokenUsage/updated', threadId, id, total });
  send({
    method: 'thread/tokenUsage/updated',
    params: { threadId, turnId: id, tokenUsage: { last, total } },
  });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id: rpcId, method, params, result } = JSON.parse(line);
  if (rpcId === undefined) return;
  const reply = (value) => send({ id: rpcId, result: value });
  if (pending.has(rpcId)) {
    const run = pending.get(rpcId);
    pending.delete(rpcId);
    record({ method: 'item/tool/receipt', callId: rpcId, success: result?.success });
    send({
      method: 'item/completed',
      params: {
        threadId: run.threadId,
        turnId: run.id,
        item: {
          id: 'answer',
          type: 'agentMessage',
          text: 'PUBLIC-RUN-06 synthetic tool completed',
        },
      },
    });
    return finish(run, result?.success ? 'completed' : 'failed');
  }
  switch (method) {
    case 'initialize':
      return reply({ userAgent: 'codex_cli_rs/0.166.0' });
    case 'account/read':
      return reply({ account: null, requiresOpenaiAuth: false });
    case 'model/list':
      return reply({ data: [], nextCursor: null });
    case 'config/read':
      return reply({ config: {} });
    case 'thread/start':
      return reply({ thread: { id: 'thread-' + process.pid + '-' + ++threadCount } });
    case 'thread/read':
    case 'thread/resume':
      return reply({ thread: { id: params.threadId } });
    case 'turn/start': {
      const run = { threadId: params.threadId, id: 'turn-' + process.pid + '-' + ++turnCount };
      const input = JSON.stringify(params.input);
      const marker = input.match(/PUBLIC-RUN-02-[AB]/)?.[0];
      record({ method, ...run, marker });
      reply({ turn: { id: run.id } });
      send({ method: 'turn/started', params: { threadId: run.threadId, turn: { id: run.id } } });
      if (marker) {
        usage(run, 1);
        let emitted = false;
        run.timer = setInterval(() => {
          if (!emitted && existsSync(join(root, 'sample-' + marker))) {
            emitted = true;
            usage(run, 2);
          }
          if (existsSync(join(root, 'finish-' + marker))) {
            clearInterval(run.timer);
            pending.delete(run.id);
            finish(run);
          }
        }, 20);
        pending.set(run.id, run);
      } else if (input.includes('PUBLIC-RUN-06-TASK')) {
        const callId = 'goals-' + run.id;
        pending.set(callId, run);
        send({
          id: callId,
          method: 'item/tool/call',
          params: {
            threadId: run.threadId,
            turnId: run.id,
            callId,
            tool: 'goals_list',
            arguments: {},
          },
        });
      } else {
        setTimeout(() => finish(run), 200);
      }
      return;
    }
    case 'turn/interrupt': {
      const run = pending.get(params.turnId);
      record({ method, threadId: params.threadId, id: params.turnId });
      reply({});
      if (run) {
        clearInterval(run.timer);
        pending.delete(run.id);
        finish(run, 'interrupted');
      }
      return;
    }
    default:
      return reply({});
  }
});
`;

export async function open(spec, { directory, signal, engineering }) {
  const root = join(directory, 'host');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const driverScript = join(root, 'synthetic-codex-driver.mjs');
  const profilesPath = join(root, 'profiles.json');
  const wirePath = join(root, 'wire.jsonl');
  await writeFile(driverScript, syntheticCodexDriverSource, { mode: 0o600 });
  await writeFile(wirePath, '', { mode: 0o600 });
  await writeFile(
    profilesPath,
    JSON.stringify({
      sessions: { main: { toolNames: spec.toolNames ?? ['goals_list'] } },
      profiles: [
        {
          profileId: 'codex',
          kind: 'codex',
          cwd: root,
          codexHome: join(root, 'codex-home'),
          command: process.execPath,
          commandArgs: [driverScript, root],
        },
      ],
    }),
    { mode: 0o600 },
  );

  const bootstrapToken = 'run-eval-isolated-local-token-at-least-32';
  const service = await startRuntimeService(
    readConfig(
      {},
      {
        version: 1,
        logLevel: 'silent',
        pluginCatalog: catalogPath,
        gateway: { host: '127.0.0.1', port: 0 },
        storage: { dataRoot: join(root, 'data') },
        runtimeConfigPath: profilesPath,
        memory: { enabled: false },
        selfCheck: { enabled: false },
        agent: { config: { workspaceRoot: join(root, 'agents') } },
        accounts: [
          {
            tenantId: 'local',
            accountId: 'bootstrap',
            token: bootstrapToken,
          },
        ],
      },
      { cwd: root },
    ),
  );

  return {
    url: service.url,
    token: bootstrapToken,
    profileId: 'codex',
    root,
    signal,
    engineering,
    signalDriver: (name) => writeFile(join(root, name), '', { mode: 0o600 }),
    readWire: async () =>
      (await readFile(wirePath, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    async close() {
      await Promise.allSettled(
        ['A', 'B'].map((id) => writeFile(join(root, 'finish-PUBLIC-RUN-02-' + id), '')),
      );
      await service.stop();
    },
  };
}
