import assert from 'node:assert/strict';

export async function readEvidenceRecords(storage, context, collections) {
  return storage.transaction(context, async (tx) => {
    const records = {};
    for (const collection of collections) {
      const items = [];
      const cursors = new Set();
      let cursor;
      do {
        const page = await tx.list(collection, { limit: 100, ...(cursor ? { cursor } : {}) });
        items.push(...page.items);
        cursor = page.nextCursor;
        assert.ok(
          !cursor || !cursors.has(cursor),
          collection + ' evidence pagination repeated a cursor',
        );
        if (cursor) cursors.add(cursor);
      } while (cursor);
      records[collection] = items;
    }
    return records;
  });
}
