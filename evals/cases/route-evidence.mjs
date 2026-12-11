import { hashBytes } from '../harness/files.mjs';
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
export async function readRouteEvidence(storage, context, requestId) {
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
export function projectRouteOutcome(evidence, expected, trial, sourcePath) {
  const { event, requestId, capturedAt } = evidence;
  const receipt = trial.receipts[0];
  const window = trial.window;
  if (
    !window ||
    !receipt ||
    receipt.status !== 'persisted' ||
    receipt.requestId !== requestId ||
    !event ||
    event.eventId !== hashBytes(requestId) ||
    event.eventId !== receipt.eventId ||
    event.received.event.request_id !== requestId ||
    event.received.receive_timestamp !== receipt.receivedAt ||
    receipt.receivedAt !== window.t0
  )
    return null;
  const captureTime = Date.parse(capturedAt);
  const t0 = Date.parse(window.t0);
  const sealed = captureTime >= Date.parse(window.sealAt);
  const ref = (pointer) => ({ path: sourcePath, pointer });
  const containsAnchor = (entry) =>
    entry.event.request_id === requestId && entry.receive_timestamp === window.t0;
  const evaluation = event.evaluation;
  const decisionIndex = evidence.eventBatches.rows.findIndex(
    ({ id }) => id === evaluation?.batchId,
  );
  const decision = evidence.eventBatches.rows[decisionIndex]?.value;
  const decidedEvents = decision?.result?.events.filter(containsAnchor) ?? [];
  const decidedAt = Date.parse(decision?.evaluatedAt ?? '');
  const confirmedDecision =
    evaluation?.status === 'decided' &&
    decision?.input?.batch_id === evaluation.batchId &&
    decision.result?.batch_id === evaluation.batchId &&
    decision.input.events.some(containsAnchor) &&
    decidedEvents.length === evaluation.decisions.length &&
    decidedEvents.length > 0 &&
    decidedEvents.every(({ decision_result: { target, tag } }) =>
      evaluation.decisions.some(
        (entry) =>
          entry.target.type === target.type && entry.target.id === target.id && entry.tag === tag,
      ),
    ) &&
    decidedAt >= t0 &&
    decidedAt <= captureTime;
  const deliveries = new Map();
  const parentBatches = new Set();
  let inconsistentDelivery = false;
  for (const [index, row] of evidence.eventDeliveries.rows.entries()) {
    const delivery = row.value;
    if (!delivery.batch.events.some(({ event }) => event.request_id === requestId)) continue;
    if (
      row.id !== delivery.deliveryId ||
      !delivery.parentBatchId ||
      delivery.batch.batch_id !== delivery.parentBatchId ||
      !delivery.batch.events.some(containsAnchor) ||
      deliveries.has(delivery.deliveryId) ||
      parentBatches.has(delivery.parentBatchId)
    ) {
      inconsistentDelivery = true;
      continue;
    }
    deliveries.set(delivery.deliveryId, { value: delivery, index });
    parentBatches.add(delivery.parentBatchId);
  }
  const observed = new Set(
    evidence.conversations.rows
      .filter(({ id, value }) => id === value.conversationId)
      .map(({ id }) => id),
  );
  const receiptIndexes = new Map(evidence.receipts.rows.map(({ id }, index) => [id, index]));
  const messageKey = (conversationId, messageId) => JSON.stringify([conversationId, messageId]);
  const anchoredMessages = new Map();
  let incompleteJoin = false;
  for (const [index, { value }] of evidence.messages.rows.entries()) {
    if (!value.sourceRef?.startsWith('event:') || !parentBatches.has(value.sourceRef.slice(6)))
      continue;
    const key = messageKey(value.conversationId, value.messageId);
    if (anchoredMessages.has(key)) incompleteJoin = true;
    anchoredMessages.set(key, { value, index });
  }
  const turns = [];
  const acceptedMessages = new Set();
  const acceptedDeliveries = new Set();
  const acceptedReceipts = new Set();
  for (const [index, row] of evidence.work.rows.entries()) {
    const work = row.value;
    const { conversationId, turnId, messageId } = work.view;
    const delivery = deliveries.get(work.clientMessageId);
    const parentBatch = work.trigger?.kind === 'event' ? work.trigger.sourceId : undefined;
    const key = messageKey(conversationId, messageId);
    const message = anchoredMessages.get(key);
    if (!delivery && !message && !(parentBatch && parentBatches.has(parentBatch))) continue;
    const deliveryId = work.clientMessageId;
    const receiptId = hashBytes(JSON.stringify([conversationId, deliveryId]));
    const matchingReceiptIndex = receiptIndexes.get(receiptId);
    const matchingReceipt =
      matchingReceiptIndex === undefined
        ? undefined
        : evidence.receipts.rows[matchingReceiptIndex]?.value;
    if (
      !delivery ||
      !message ||
      row.id !== turnId ||
      !turnId ||
      !conversationId ||
      parentBatch !== delivery.value.parentBatchId ||
      message.value.sourceRef !== `event:${parentBatch}` ||
      message.value.conversationId !== conversationId ||
      matchingReceiptIndex === undefined ||
      matchingReceipt?.status !== 'queued' ||
      matchingReceipt.messageId !== messageId
    ) {
      incompleteJoin = true;
      continue;
    }
    const accepted = work.enqueuedAt;
    const acceptedAt =
      typeof accepted === 'number' &&
      Number.isSafeInteger(accepted) &&
      accepted >= t0 &&
      accepted <= captureTime
        ? new Date(accepted).toISOString()
        : null;
    if (acceptedAt === null || !observed.has(conversationId)) incompleteJoin = true;
    acceptedMessages.add(key);
    acceptedDeliveries.add(deliveryId);
    acceptedReceipts.add(receiptId);
    turns.push({
      conversationId,
      turnId,
      batchId: delivery.value.parentBatchId,
      deliveryId,
      acceptedAt,
      refs: [
        ref(`/eventDeliveries/rows/${delivery.index}/value`),
        ref(`/messages/rows/${message.index}/value`),
        ref(`/receipts/rows/${matchingReceiptIndex}/value`),
        ref(`/work/rows/${index}/value`),
      ],
    });
  }
  const acknowledgedId =
    event.delivery?.status === 'accepted' ? event.delivery.receipt.batch_id : null;
  if (acknowledgedId !== null && !deliveries.has(acknowledgedId)) inconsistentDelivery = true;
  for (const deliveryId of deliveries.keys()) {
    for (const conversationId of observed) {
      const receiptId = hashBytes(JSON.stringify([conversationId, deliveryId]));
      if (receiptIndexes.has(receiptId) && !acceptedReceipts.has(receiptId)) incompleteJoin = true;
    }
  }
  if (
    [...anchoredMessages.keys()].some((id) => !acceptedMessages.has(id)) ||
    (acknowledgedId !== null && !acceptedDeliveries.has(acknowledgedId))
  )
    incompleteJoin = true;
  const slice = (reason, pointers) => ({
    state: reason === null && sealed ? 'complete' : 'partial',
    through: Number.isFinite(captureTime) ? capturedAt : null,
    reason: reason ?? (sealed ? null : 'Snapshot was taken before seal'),
    refs: pointers.map(ref),
  });
  const scanComplete = (collection) => collection.complete && collection.pages > 0;
  const batchGap = ![evidence.eventBatches, evidence.eventDeliveries].every(scanComplete);
  const ledgerGap =
    ![evidence.conversations, evidence.messages, evidence.receipts, evidence.work].every(
      scanComplete,
    ) || observed.size !== evidence.conversations.rows.length;
  return {
    schemaVersion: 1,
    trialId: trial.admission.trialId,
    eventId: event.eventId,
    scope: { expected, observedConversationIds: [...observed] },
    turns,
    coverage: {
      ingress: slice(null, ['/event', '/capturedAt']),
      eventBatches: slice(
        batchGap || inconsistentDelivery || !confirmedDecision
          ? 'A complete anchored Decision and consistent frozen delivery scan could not be established'
          : null,
        ['/eventBatches', '/eventDeliveries'],
      ),
      conversationLedger: slice(
        ledgerGap || incompleteJoin || !Object.values(expected).every((id) => observed.has(id))
          ? 'The all-conversation scan or a persisted delivery join is incomplete'
          : null,
        ['/conversations', '/messages', '/receipts', '/work'],
      ),
    },
  };
}

/** Match Decision questions and answers for this Event and its persisted batch. */
export function decisionCoversEvent(calls, storedEvent) {
  const event = storedEvent.received.event;
  const { batchId, decisions } = storedEvent.evaluation ?? {};
  if (!batchId || !decisions?.length) return false;
  const key = ({ type, id }) => JSON.stringify([type, id]);
  const expected = new Map(decisions.map(({ target, tag }) => [key(target), tag]));
  const matched = new Set();
  for (const { batchId: callBatchId, submission, answers } of calls ?? []) {
    if (callBatchId !== batchId || !submission || !answers) continue;
    const { state, questions } = JSON.parse(submission.slice(submission.indexOf('\n') + 1));
    if (typeof state !== 'string' || !Array.isArray(questions)) return false;
    const related = questions.filter(({ request_id }) => request_id === event.request_id);
    if (!related.length) continue;
    const sections = state.split(/^【([^】]+)】\s*$/m);
    const source = sections.findIndex(
      (section, index) =>
        index % 2 === 1 &&
        /^events\[\d+\]\.event$/.test(section) &&
        sections[index + 1].split('\n').includes('request_id: ' + event.request_id),
    );
    const body =
      source < 0 ? undefined : sections[sections.indexOf(sections[source] + '.body') + 1];
    const { event_id, text } = event.body;
    if (
      typeof event_id !== 'string' ||
      typeof text !== 'string' ||
      body?.trim() !== 'event_id: ' + event_id + '\ntext: ' + text
    )
      return false;
    for (const { id, target } of related) {
      if (!target || !Object.hasOwn(answers, id)) return false;
      const targetId = key(target);
      // Public Runtime can persist the non-dispatch record label as trash after model routing.
      const persistedTag = expected.get(targetId);
      const modelTag = answers[id];
      if (
        matched.has(targetId) ||
        (persistedTag !== modelTag && !(modelTag === 'record' && persistedTag === 'trash'))
      )
        return false;
      matched.add(targetId);
    }
  }
  return matched.size === expected.size;
}
