import { startHarnessRuntime } from '../harness/product-runtime.mjs';
import { readRouteEvidence } from './route-evidence.mjs';
import { openWebhook } from './webhook-ingress.mjs';

export async function prepare(
  task,
  fixture,
  _variantId,
  { environment, trial, archive, defer, productRoot },
) {
  const { clock } = environment;
  const { trialId } = trial.admission;
  const { timeline } = task.variants[0];
  const calls = [];
  const runtime = await startHarnessRuntime({
    trialId,
    environment,
    productRoot,
    calls,
    userProfile: fixture.userProfile,
    selectRequest: (id) => id.includes(':' + trialId + '-'),
  });
  defer(runtime.close);
  const { chat, request, profileId, storage, context } = runtime;
  const main = await chat.main(profileId);
  const goal = await chat.followGoal({ ...fixture.goal, rules: [] });
  const conversation = await chat.goalConversation(goal.goalId, profileId);
  const webhook = await openWebhook(chat, request);
  const expected = { main: main.conversationId, goal: conversation.conversationId };
  const receipts = [];
  let t0;
  return {
    async drive() {
      for (const { eventKey, offsetMs, input } of timeline) {
        if (t0) await clock.waitUntil(t0 + offsetMs);
        const receipt = await webhook.send({
          event_id: trialId + '-' + eventKey,
          text: input.text,
        });
        if (!t0) {
          t0 = Date.parse(receipt.receivedAt);
          clock.anchor(t0);
        }
        receipts.push({ eventKey, receipt });
      }
    },
    async capture() {
      const events = [];
      for (const { eventKey, receipt } of receipts)
        events.push({
          eventKey,
          receipt,
          raw: await readRouteEvidence(storage, context, receipt.requestId),
        });
      await archive('triage.json', { events, calls, expected, window: trial.window });
    },
    async diagnose() {},
  };
}
