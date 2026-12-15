import { hashBytes } from './files.mjs';
import assert from 'node:assert/strict';
import { readEvidenceRecords } from './evidence-storage.mjs';

async function scan(tx, collection) {
  const result = { rows: [], complete: false, pages: 0, reason: null };
  let cursor;
  const seen = new Set();
  for (;;) {
    try {
      const page = await tx.list(collection, {
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      result.pages++;
      if (page.items.some(({ id }) => seen.has(id))) {
        result.reason = `${collection} returned an overlapping page`;
        return result;
      }
      for (const row of page.items) seen.add(row.id);
      result.rows.push(...page.items);
      if (page.nextCursor === undefined) {
        result.complete = true;
        return result;
      }
      if (page.nextCursor === cursor || page.nextCursor !== page.items.at(-1)?.id) {
        result.reason = `${collection} returned an invalid continuation cursor`;
        return result;
      }
      cursor = page.nextCursor;
    } catch (error) {
      result.reason = `${collection} could not be read: ${error instanceof Error ? error.message : String(error)}`;
      return result;
    }
  }
}
async function readRouteEvidence(storage, context, requestId) {
  return storage.transaction(context, async (tx) => {
    const capturedAt = new Date().toISOString();
    const event = await tx.get('events', hashBytes(requestId));
    return {
      requestId,
      capturedAt,
      event: event?.value ?? null,
      eventBatches: await scan(tx, 'event_batches'),
      eventDeliveries: await scan(tx, 'event_deliveries'),
      conversations: await scan(tx, 'conversation-views'),
      messages: await scan(tx, 'conversation-messages'),
      receipts: await scan(tx, 'conversation-deliveries'),
      work: await scan(tx, 'conversation-work'),
    };
  });
}
async function collectPages(read) {
  const items = [];
  const seen = new Set();
  let cursor;
  let version;
  do {
    const page = await read(cursor);
    if (cursor) assert.equal(page.version, version, 'List changed during pagination');
    version = page.version;
    items.push(...page.items);
    cursor = page.nextCursor;
    assert.ok(!seen.has(cursor), 'Repeated storage continuation cursor');
    seen.add(cursor);
  } while (cursor);
  return items;
}

// These durable records cross-check Gateway results. Keep collection names and
// pagination here until the SDK can provide equivalent independent evidence.
export function durableObserver({ storage, context, chat }) {
  async function records(name) {
    return (await readEvidenceRecords(storage, context, [name]))[name];
  }
  const storedTasks = () =>
    collectPages((cursor) =>
      storage.tasks.listAll(context.scope, {
        limit: 100,
        ...(cursor ? { cursor } : {}),
      }),
    );

  return {
    storedTasks,
    gatewayTasks: () => collectPages((cursor) => chat.allTasks(cursor)),
    route: (requestId) => readRouteEvidence(storage, context, requestId),
    decisions: () => records('event_requests'),
    messages: async () => (await records('conversation-messages')).map((row) => row.value),
    outputs: async () => (await records('output-requests')).map((row) => row.value),
    work: (clientMessageId) =>
      storage.transaction(context, async (tx) =>
        (
          await collectPages((cursor) =>
            tx.list('conversation-work', {
              limit: 100,
              ...(cursor ? { cursor } : {}),
            }),
          )
        )
          .map(({ value }) => value)
          .filter((entry) => entry.clientMessageId === clientMessageId)
          .map(({ view, clientMessageId: id }) => ({ ...view, clientMessageId: id })),
      ),
  };
}
