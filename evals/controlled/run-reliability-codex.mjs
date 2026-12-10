import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const root = process.argv[2];
let threadCount = 0;
let turnCount = 0;
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const record = (value) =>
  appendFileSync(join(root, 'wire.jsonl'), JSON.stringify({ at: Date.now(), ...value }) + '\n');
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
      } else if (existsSync(join(root, 'reject-authorization'))) {
        setTimeout(
          () =>
            finish(run, 'failed', {
              message: '{"status":401}',
              codexErrorInfo: 'unauthorized',
            }),
          100,
        );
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
        setTimeout(() => finish(run), 400);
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
