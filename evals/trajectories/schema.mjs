export const limit = 1024;
export const channels = ['engineering', 'agent'];

export const validKind = (kind) =>
  typeof kind === 'string' && /^[a-z][a-z0-9_.-]{0,63}$/.test(kind);

// Scalar metadata only. Keep bodies, configuration, headers and arbitrary errors out of IPC traces.
const keys = new Set([
  'errorName',
  'errorCode',
  'hint',
  'location',
  'method',
  'adapter',
  'builder',
  'status',
  'reason',
  'httpStatus',
  'durationMs',
  'queueMs',
  'setupMs',
  'elapsedMs',
  'stage',
  'source',
  'sourceTime',
  'messageSeq',
  'messageId',
  'conversationId',
  'runId',
  'sessionId',
  'operationId',
  'callId',
  'tool',
  'role',
  'phase',
  'model',
  'inputTokens',
  'outputTokens',
  'cachedInputTokens',
  'count',
  'toolCalls',
  'failedToolCalls',
  'complete',
  'onTime',
  'latencyMs',
  'goalId',
  'taskId',
  'triggerKind',
  'memoryId',
  'revision',
  'rank',
  'mode',
  'partial',
  'state',
  'requestId',
  'eventId',
  'batchId',
  'deliveryId',
  'target',
  'action',
  'projected',
  'candidateCount',
  'code',
  'signal',
  'checkpoint',
  'digest',
  'endpoint',
  'questionId',
]);
const identifier = /^[a-zA-Z0-9_.:@-]{1,192}$/;
export function fieldsOf(fields) {
  return Object.fromEntries(
    Object.entries(fields).filter(
      ([key, value]) =>
        keys.has(key) &&
        (Number.isFinite(value) ||
          typeof value === 'boolean' ||
          (typeof value === 'string' && identifier.test(value))),
    ),
  );
}
