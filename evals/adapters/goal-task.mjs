import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createChatClient } from '@hi-harness/client-sdk';
import { collectCorrelatedUsage, recordRun } from './run-trace.mjs';
import { transport } from './transport.mjs';

const goalTaskTools = new Set(['tasks_list', 'tasks_get', 'tasks_create', 'tasks_edit']);

async function collectAllTasks(chat) {
  const items = [];
  const seen = new Set();
  let cursor;
  do {
    const page = await chat.allTasks(cursor, 100);
    items.push(...page.items);
    cursor = page.nextCursor;
    assert.ok(!cursor || !seen.has(cursor), 'Repeated task pagination cursor');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return items;
}

function extractTaskToolReceipts(messages) {
  const calls = new Map();
  return (messages ?? []).flatMap(({ content }) =>
    (content ?? []).flatMap((part) => {
      if (part.type === 'tool_call') {
        if (goalTaskTools.has(part.name)) calls.set(part.callId, part.name);
        return [];
      }
      if (part.type !== 'tool_result' || calls.get(part.callId) !== part.name) return [];
      return [
        {
          name: part.name,
          callId: part.callId,
          accepted: !part.isError,
          taskId: part.result?.taskId,
          revision: part.result?.revision,
        },
      ];
    }),
  );
}

export async function execute(handle, input, { window, signal, capture, trace }) {
  const api = transport(handle);
  const chat = createChatClient(api);
  const startDate = new Date().toISOString().slice(0, 10);

  await api.request('/v1/background-budget', 'POST', { limit: null, remindersEnabled: false });
  const main = await chat.main(handle.profileId);
  const { goalId } = await chat.followGoal({ ...input.goal, rules: [] });
  const session = await chat.goalConversation(goalId, handle.profileId);
  const { conversationId } = session;
  trace('goal.created', { stage: 'goal-run', source: 'goal-task', goalId, conversationId });

  let seededTask = null;
  if (input.seedTask) {
    seededTask = await chat.createTask(goalId, input.seedTask);
    trace('task.seeded', {
      stage: 'task',
      goalId,
      taskId: seededTask.taskId,
      revision: seededTask.revision,
    });
  }
  const before = await collectAllTasks(chat);
  assert.equal(before.length, input.seedTask ? 1 : 0, 'Unexpected initial Task count');

  const marker = 'CHANGE-' + randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase();
  const promptText = input.text.replace('{{MARKER}}', marker);
  const clientMessageId = 'goal-task-' + randomUUID();
  const sent = await chat.send(conversationId, promptText, clientMessageId);
  const message = sent.messages.find((m) => m.clientMessageId === clientMessageId);
  assert.ok(message?.id, 'Missing Goal conversation message receipt');

  const acceptedAt = performance.now();
  const receipt = { conversationId, messageId: message.id, goalId };
  trace('message.accepted', receipt);
  capture({ ...receipt, marker, before, complete: false });

  let run;
  let previousState;
  while (performance.now() - acceptedAt < window.observeUntilMs) {
    const snapshot = await chat.get(conversationId);
    run = (snapshot.runs ?? []).find(
      (r) => r.trigger?.kind === 'human' && r.trigger.messageId === message.id,
    );
    if (run) {
      const state = JSON.stringify([run.runId, run.status, run.toolCalls, run.failedToolCalls]);
      if (state !== previousState) {
        previousState = state;
        trace('run.observed', {
          conversationId,
          runId: run.runId,
          ...(run.sessionId && { sessionId: run.sessionId }),
          triggerKind: 'human',
          status: run.status,
          toolCalls: run.toolCalls,
          failedToolCalls: run.failedToolCalls,
          sourceTime: run.endedAt ?? run.startedAt,
        });
      }
    }
    if (run?.endedAt) break;
    await delay(250, undefined, { signal });
  }

  const latencyMs = performance.now() - acceptedAt;
  let detail = null;
  if (run) {
    detail = await recordRun(handle, { conversationId, messageId: message.id }, run, trace);
  } else {
    trace('run.unavailable', { conversationId, messageId: message.id, reason: 'missing_run' });
  }

  const [tasks, mainAfter] = await Promise.all([
    collectAllTasks(chat),
    chat.get(main.conversationId),
  ]);
  const taskToolReceipts = detail ? extractTaskToolReceipts(detail.messages) : [];
  for (const toolReceipt of taskToolReceipts) {
    trace('task.write', {
      stage: 'task-tool',
      ...(run?.runId && { runId: run.runId }),
      tool: toolReceipt.name,
      callId: toolReceipt.callId,
      ...(toolReceipt.taskId && { taskId: toolReceipt.taskId }),
      ...(Number.isFinite(toolReceipt.revision) && { revision: toolReceipt.revision }),
      status: toolReceipt.accepted ? 'ok' : 'error',
    });
  }
  trace('tasks.read', {
    stage: 'task',
    goalId,
    ...(run?.runId && { runId: run.runId }),
    count: tasks.length,
    latencyMs,
    onTime: latencyMs <= window.deadlineMs,
    complete: Boolean(run?.endedAt),
  });

  const complete = Boolean(run?.endedAt && detail);
  const observation = {
    goalId,
    conversationId,
    messageId: message.id,
    marker,
    before,
    run: run
      ? {
          runId: run.runId,
          status: run.status,
          startedAt: run.startedAt,
          endedAt: run.endedAt,
          toolCalls: run.toolCalls,
        }
      : null,
    taskTools: taskToolReceipts,
    tasks,
    mainNotified: (mainAfter.messages ?? []).length > (main.messages ?? []).length,
    latencyMs,
    onTime: latencyMs <= window.deadlineMs,
    complete,
    completeByStage: {
      'goal-run': Boolean(run?.endedAt),
      'task-tool': complete,
      task: complete,
    },
  };
  capture(observation);

  const usage = run
    ? await collectCorrelatedUsage(chat, { startDate, runIds: [run.runId] }, trace)
    : { complete: false, operations: [] };
  return { observation, usage };
}
