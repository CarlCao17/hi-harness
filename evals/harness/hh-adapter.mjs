import { openWebhook } from './webhook-ingress.mjs';
import { durableObserver } from './durable-observer.mjs';

// Only public SDK and Gateway operations can change product state.
export function createHHAdapter(runtime, { calls, watchRequest, flushSessions }) {
  const { chat, request, profileId, readTaskProbe } = runtime;
  return {
    chat,
    profileId,
    calls,
    readTaskProbe,
    flushSessions,
    observe: durableObserver(runtime),
    disableReminders: () =>
      request('/v1/background-budget', 'POST', { limit: null, remindersEnabled: false }),
    configureOutputs: (settings) => request('/v1/outputs/settings', 'POST', settings),
    listTasks: () => request('/v1/tasks?limit=100'),
    async openWebhook() {
      const webhook = await openWebhook(chat, request);
      return {
        connectionId: webhook.connectionId,
        send(body) {
          watchRequest(webhook.connectionId + ':' + body.event_id);
          return webhook.send(body);
        },
      };
    },
  };
}
