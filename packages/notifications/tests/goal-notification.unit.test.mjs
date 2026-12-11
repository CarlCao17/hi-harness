import assert from 'node:assert/strict';
import test from 'node:test';

import { notifyGoal } from '../dist/index.js';

test('a Task handoff appends the exact reference from its owning Goal', async () => {
  const messages = [];
  let edited = ['owned-task'];
  const scope = { tenantId: 'test', accountId: 'owner', agentId: 'agent' };
  const context = { scope, principalId: 'owner' };
  const dependencies = {
    storage: {
      goals: {
        get: async () => ({
          goalId: 'goal',
          ownerPrincipalId: 'owner',
          homeConversationId: 'main',
        }),
      },
      tasks: {
        get: async (actualScope, taskId) => {
          assert.equal(actualScope, scope);
          return { taskId, goalId: taskId === 'owned-task' ? 'goal' : 'other-goal' };
        },
      },
    },
    conversations: {
      get: async (_context, id) =>
        id === 'goal-chat'
          ? { conversationId: id, purpose: 'goal', goalId: 'goal' }
          : { conversationId: id, purpose: 'main' },
      getRecordedRun: async (_context, conversationId, runId) => {
        assert.equal(conversationId, 'goal-chat');
        assert.equal(runId, 'goal-run');
        return {
          messages: [
            {
              content: [
                ...edited.map((taskId) => ({
                  type: 'tool_result',
                  name: 'tasks_edit',
                  isError: false,
                  result: { taskId },
                })),
                {
                  type: 'tool_result',
                  name: 'tasks_edit',
                  isError: true,
                  result: { taskId: 'other-task' },
                },
                {
                  type: 'tool_result',
                  name: 'tasks_get',
                  isError: false,
                  result: { taskId: 'other-task' },
                },
              ],
            },
          ],
        };
      },
      deliver: async (_context, message) => {
        messages.push(message);
        return { message: { messageId: 'handoff' } };
      },
    },
  };
  const input = {
    origin: { conversationId: 'goal-chat', runId: 'goal-run' },
    operationId: 'handoff-op',
    wake: 'now',
    summary: 'Task review is blocked',
  };
  await assert.rejects(notifyGoal(dependencies, context, { ...input, taskId: 'other-task' }), {
    code: 'not_found',
  });
  assert.equal(messages.length, 0);
  const receipt = await notifyGoal(dependencies, context, { ...input, taskId: 'owned-task' });
  assert.equal(receipt.messageId, 'handoff');
  assert.equal(receipt.taskId, 'owned-task');
  assert.equal(messages[0].text, 'Task review is blocked\nTask ID: owned-task');
  assert.equal(messages[0].trigger.summary, messages[0].text);
  assert.equal(messages[0].trigger.runId, 'goal-run');
  assert.equal(messages[0].conversationId, 'main');

  const unresolved = { ...input, summary: 'Task review is blocked (taskId: undefined)' };
  await notifyGoal(dependencies, context, unresolved);
  assert.equal(
    messages[1].text,
    'Task review is blocked (taskId: owned-task)\nTask ID: owned-task',
  );
  await notifyGoal(dependencies, context, {
    ...input,
    summary: 'Task review is blocked. Task ID: undefined.',
  });
  assert.equal(
    messages[2].text,
    'Task review is blocked. taskId: owned-task.\nTask ID: owned-task',
  );
  await notifyGoal(dependencies, context, {
    ...input,
    summary: 'The review task (undefined) remains open',
  });
  assert.equal(messages[3].text, 'The review task (owned-task) remains open\nTask ID: owned-task');
  await notifyGoal(dependencies, context, input);
  assert.equal(messages[4].text, 'Task review is blocked\nTask ID: owned-task');
  edited = ['owned-task', 'other-task'];
  await assert.rejects(notifyGoal(dependencies, context, unresolved), { code: 'invalid_request' });
  edited = [];
  await assert.rejects(notifyGoal(dependencies, context, unresolved), { code: 'invalid_request' });
  await notifyGoal(dependencies, context, { ...input, summary: 'General Goal progress' });
  assert.equal(messages[5].text, 'General Goal progress');
  assert.equal(messages.length, 6);
});
