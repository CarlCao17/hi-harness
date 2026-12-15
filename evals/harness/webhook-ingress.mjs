import assert from 'node:assert/strict';

export async function openWebhook(chat, request) {
  const { applications } = await chat.channelApplications({ search: 'webhook' });
  const application = applications.find(({ pluginId }) => pluginId === 'webhook');
  assert.ok(application, 'Public Webhook must be available');
  const { connectionId } = await chat.addChannel(application, {
    name: 'Synthetic evaluation events',
  });
  const { url } = await chat.channelIngressUrl(connectionId);
  const target = new URL(url);
  assert.equal(target.hostname, '127.0.0.1');
  return {
    connectionId,
    async send(body) {
      const response = await fetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
        redirect: 'error',
      });
      assert.ok(response.ok, 'Synthetic Webhook ingress failed');
      const [receipt] = await response.json();
      assert.equal(receipt.status, 'persisted');
      const { received } = await request('/v1/events/' + receipt.eventId);
      const requestId = connectionId + ':' + body.event_id;
      assert.equal(received.event.request_id, requestId);
      assert.deepEqual(received.event.body, body);
      return { ...receipt, requestId, receivedAt: received.receive_timestamp };
    },
  };
}
