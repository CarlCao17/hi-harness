import assert from 'node:assert/strict';
import test from 'node:test';
import { createGoalFollowups } from '../dist/index.js';

const draftId = 'review-draft';
const command = 'confirm ' + draftId + ' 2';
const origin = { conversationId: 'main', runId: 'run' };
const context = { principalId: 'owner' };

async function attempt({ text = '同意', native, preparedRunId = 'prepare' }) {
  const draft = {
    revision: 2,
    value: {
      owner: 'owner',
      pluginId: 'fixture',
      ideaId: 'followup',
      conversationId: origin.conversationId,
      preparedRunId,
      preparedAfterSeq: 5,
      state: 'ready',
    },
  };
  const messages = [{ messageId: 'start', role: 'user', seq: 6, text }];
  const events = [];
  if (native) {
    const {
      answer = command,
      offered = command,
      status = 'accepted',
      runId = origin.runId,
      revision = 2,
      askedSequence = 2,
      cancel = false,
    } = native;
    messages.push({
      role: 'user',
      seq: 7,
      userInputReply: {
        requestId: 'question',
        runId,
        receipt: { status },
        answers: { confirmation: { answers: [answer] } },
      },
    });
    if (cancel)
      messages.push({ role: 'user', seq: 8, text: 'Cancel', steering: { runId: origin.runId } });
    events.push(
      {
        type: 'tool_completed',
        name: 'goals_prepare_followup',
        sequence: 1,
        failed: false,
        result: { draftId, revision },
      },
      {
        type: 'user_input_required',
        sequence: askedSequence,
        request: {
          id: 'question',
          questions: [{ id: 'confirmation', options: [{ label: offered }, { label: 'Decline' }] }],
        },
      },
    );
  }
  const boundary = new Error('authorized to call durable confirmation');
  let reads = 0;
  const followups = createGoalFollowups({
    pluginId: 'fixture',
    ideaId: 'followup',
    storage: {
      transaction: async (_context, callback) => {
        if (++reads > 1) throw boundary;
        return callback({ get: async () => draft });
      },
    },
    conversations: {
      snapshot: async () => ({
        turns: [{ runId: origin.runId, messageId: 'start' }],
        messages,
        runtimeRuns: [{ run: { runId: origin.runId }, events }],
      }),
    },
  });
  return followups.confirmFromChat(context, { draftId, expectedRevision: 2 }, origin).catch((e) => {
    if (e === boundary) return 'authorized';
    if (e.code === 'forbidden') return 'forbidden';
    throw e;
  });
}

test('follow-up accepts only a human choice bound to the current draft and revision', async () => {
  assert.equal(await attempt({ text: command }), 'authorized');
  assert.equal(await attempt({ native: {} }), 'authorized');
  assert.equal(await attempt({ native: {}, preparedRunId: origin.runId }), 'authorized');
  for (const fixture of [
    { text: '同意启用这份跟进草稿' },
    { text: 'confirm other-draft 2' },
    { text: 'confirm ' + draftId + ' 1' },
    { native: { answer: 'Decline' } },
    { native: { offered: 'Yes' } },
    { native: { answer: command, status: 'unknown' } },
    { native: { runId: 'other-run' } },
    { native: { cancel: true } },
    { native: { revision: 1 }, preparedRunId: origin.runId },
    { native: { askedSequence: 0 }, preparedRunId: origin.runId },
  ]) {
    assert.equal(await attempt(fixture), 'forbidden', JSON.stringify(fixture));
  }
});
