import { diagnostic } from '../core/diagnostics.mjs';
import { createChatClient } from '@hi-harness/client-sdk';
import { transport } from './transport.mjs';

function triggerMatches(trigger, correlation) {
  const expectedKind = correlation.triggerKind ?? (correlation.messageId ? 'human' : 'any');
  if (expectedKind === 'any') return true;
  if (trigger?.kind !== expectedKind) return false;
  if (expectedKind === 'human')
    return !correlation.messageId || trigger.messageId === correlation.messageId;
  if (expectedKind === 'event')
    return !correlation.sourceId || trigger.sourceId === correlation.sourceId;
  if (expectedKind === 'session')
    return !correlation.parentRunId || trigger.runId === correlation.parentRunId;
  return true;
}

// This diagnostic read has its own bounded budget after each observed Run completes.
// Never copy free text, arguments, tool output, memory excerpts or data from sibling Runs.
export async function recordRun(handle, correlation, run, trace, options = {}) {
  const { conversationId } = correlation;
  const { runId } = run;
  const timeoutMs = options.timeoutMs ?? 4000;
  const base = { runId, conversationId, source: 'chat.run' };
  try {
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (handle.signal) signals.unshift(handle.signal);
    const signal = AbortSignal.any(signals);
    const detail = await createChatClient(transport({ ...handle, signal })).run(
      conversationId,
      runId,
    );
    if (
      detail.runId !== runId ||
      detail.conversationId !== conversationId ||
      !triggerMatches(detail.trigger, correlation)
    ) {
      trace('run.unavailable', { ...base, reason: 'identity_mismatch' });
      return null;
    }
    const triggerKind = detail.trigger?.kind;
    for (const memory of detail.recalledMemories ?? [])
      trace('memory.injected', { ...base, memoryId: memory.memoryId });
    let count = 0;
    for (const message of detail.messages) {
      const meta = {
        ...base,
        messageSeq: message.seq,
        sourceTime: message.createdAt,
        messageId: message.id,
      };
      trace('message.recorded', { ...meta, role: message.role, phase: message.phase });
      for (const item of message.content) {
        if (item.type === 'tool_call') {
          count++;
          trace('tool.called', { ...meta, callId: item.callId, tool: item.name });
        } else if (item.type === 'tool_result')
          trace('tool.result', {
            ...meta,
            callId: item.callId,
            tool: item.name,
            status: item.isError ? 'error' : 'ok',
          });
      }
    }
    trace('run.detail', {
      ...base,
      ...(triggerKind && { triggerKind }),
      count,
      complete: Boolean(detail.endedAt) && count === run.toolCalls,
    });
    return detail;
  } catch (error) {
    trace('run.unavailable', { ...base, reason: 'detail_unavailable', ...diagnostic(error) });
    return null;
  }
}

function tokens(usage) {
  if (!usage) return {};
  const { inputTokens, outputTokens, cachedInputTokens } = usage;
  return { inputTokens, outputTokens, cachedInputTokens };
}

export function recordUsage(trace, runId, usage) {
  if (!usage?.complete)
    trace('usage.unavailable', { ...(runId && { runId }), reason: 'incomplete_operations' });
  for (const op of usage?.operations ?? []) {
    const inferredRunId = runId ?? (op.id?.startsWith('run:') ? op.id.slice(4) : undefined);
    const common = {
      ...(inferredRunId && { runId: inferredRunId }),
      operationId: op.id,
      model: op.model,
    };
    trace('model.operation', { ...common, ...tokens(op.usage) });
    if (!op.calls?.length) trace('calls.unavailable', { ...common, reason: 'missing_call_detail' });
    for (const call of op.calls ?? [])
      trace('model.call', {
        ...common,
        callId: call.id,
        status: call.status,
        ...tokens(call.usage),
      });
  }
}

export async function collectCorrelatedUsage(
  chat,
  { startDate, endDate = undefined, runIds = [], includeDecision = false },
  trace,
) {
  const wantedRuns = new Set(runIds.filter(Boolean).map((id) => 'run:' + id));
  try {
    const { items, hasMore } = await chat.modelUsageOperations({
      startDate,
      endDate: endDate ?? new Date().toISOString().slice(0, 10),
      utcOffsetMinutes: 0,
    });
    const operations = items
      .filter(
        (op) =>
          wantedRuns.has(op.id) ||
          (includeDecision && typeof op.id === 'string' && /^decision(?::|$)/.test(op.id)),
      )
      .map(({ id, model, usage, calls }) => ({
        id,
        model,
        usage,
        calls: calls?.map(({ id: callId, status, usage: callUsage }) => ({
          id: callId,
          status,
          usage: callUsage,
        })),
      }));
    const allRunsPresent = [...wantedRuns].every((id) => operations.some((op) => op.id === id));
    const usage = { operations, complete: !hasMore && allRunsPresent };
    if (trace) recordUsage(trace, runIds.length === 1 ? runIds[0] : undefined, usage);
    return usage;
  } catch (error) {
    trace?.('usage.failed', {
      ...(runIds.length === 1 && { runId: runIds[0] }),
      ...diagnostic(error),
    });
    return { complete: false, operations: [] };
  }
}
