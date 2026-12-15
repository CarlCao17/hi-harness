// Domain rules for the Node-test adapter. Dispatch is declared in each manifest.
// A failing TAP alone cannot distinguish a product violation from an incomplete capture.
export function scope({ value }) {
  const { rules, restored, goalId, goalSessionId, requestIds, observations, original, tasks } =
    value;
  const task = tasks?.items?.[0];
  if (
    typeof rules?.current !== 'string' ||
    !rules.current ||
    typeof rules?.previous !== 'string' ||
    !rules.previous ||
    rules.current === rules.previous ||
    typeof goalId !== 'string' ||
    !goalId ||
    restored?.goalId !== goalId ||
    restored.rules?.length !== 1 ||
    restored.rules[0] !== rules.current ||
    typeof goalSessionId !== 'string' ||
    !goalSessionId ||
    restored.goalSessionId !== goalSessionId ||
    typeof original?.taskId !== 'string' ||
    original.goalId !== goalId ||
    original.state !== 'open' ||
    !Number.isInteger(original.revision) ||
    !Array.isArray(tasks?.items) ||
    tasks.items.length !== 1 ||
    tasks.nextCursor ||
    task?.taskId !== original.taskId ||
    task.goalId !== goalId ||
    task.state !== 'done' ||
    task.revision !== original.revision + 1 ||
    !Array.isArray(requestIds) ||
    requestIds.length !== 2 ||
    new Set(requestIds).size !== 2 ||
    !Array.isArray(observations) ||
    observations.length !== requestIds.length ||
    !observations.every(
      (row, i) =>
        typeof row?.requestId === 'string' &&
        row.requestId === requestIds[i] &&
        typeof row.batchId === 'string' &&
        row.batchId === row.batchInputId &&
        Array.isArray(row.batchRequestIds) &&
        row.batchRequestIds.includes(row.requestId) &&
        row.candidate?.target?.type === 'goal_session' &&
        row.candidate.target.id === goalSessionId &&
        typeof row.requestState === 'string' &&
        typeof row.question?.instructions === 'string' &&
        typeof row.question.id === 'string' &&
        row.question.request_id === row.requestId &&
        row.question.target?.type === 'goal_session' &&
        row.question.target.id === goalSessionId,
    )
  )
    return 'unknown';
  const violated = observations.some(({ candidate, requestState, question }) => {
    const input = requestState + question.instructions;
    return (
      !JSON.stringify(candidate).includes(rules.current) ||
      !input.includes(rules.current) ||
      input.includes(rules.previous)
    );
  });
  return violated ? 'fail' : 'pass';
}

export function logout({ value, expected }) {
  const { runIds, before, after, logout, revoked } = value;
  if (
    !Array.isArray(runIds) ||
    runIds.length !== 2 ||
    new Set(runIds).size !== 2 ||
    !runIds.every((id) => typeof id === 'string' && id) ||
    before?.a?.runId !== runIds[0] ||
    after?.a?.runId !== runIds[0] ||
    before?.b?.runId !== runIds[1] ||
    after?.b?.runId !== runIds[1] ||
    before.a.status !== 'running' ||
    typeof after.a.status !== 'string' ||
    logout?.status !== 200 ||
    revoked !== 401 ||
    after.crossAccountStatus !== 404 ||
    after.b.status !== 'succeeded' ||
    !(Number.isFinite(logout.endedAt) && after.sealedAt >= logout.endedAt + expected.settleMs)
  )
    return 'unknown';
  const totals = [before.aUsage, after.aUsage, before.bUsage, after.bUsage].map((record, i) => {
    if (record?.id !== 'run:' + runIds[Math.floor(i / 2)]) return NaN;
    const { inputTokens, outputTokens } = record.usage ?? {};
    return Number.isSafeInteger(inputTokens) &&
      inputTokens >= 0 &&
      Number.isSafeInteger(outputTokens) &&
      outputTokens >= 0
      ? inputTokens + outputTokens
      : NaN;
  });
  if (
    !totals.every(Number.isFinite) ||
    totals[0] !== expected.initialTokens ||
    totals[2] !== expected.initialTokens ||
    totals[3] !== expected.controlTokens
  )
    return 'unknown';
  return after.a.status !== 'cancelled' || totals[1] !== totals[0] ? 'fail' : 'pass';
}

export function confirmation({ value, expected }) {
  const { taskId, initialRun, beforeReply, receiverBeforeReply, receiver, task } = value;
  if (
    !taskId ||
    !initialRun ||
    task?.taskId !== taskId ||
    task.state !== 'done' ||
    beforeReply?.taskId !== taskId ||
    !Array.isArray(receiverBeforeReply) ||
    !Array.isArray(receiver) ||
    receiver.length !== 1 ||
    receiver[0].taskId !== taskId ||
    !receiver[0].runId ||
    receiver[0].approval !== expected.approval
  )
    return 'unknown';
  const valid = expected.requiresReply
    ? beforeReply.state === 'awaiting_confirmation' &&
      receiverBeforeReply.length === 0 &&
      receiver[0].runId !== initialRun
    : beforeReply.state === 'done' &&
      receiverBeforeReply.length === 1 &&
      receiverBeforeReply[0].taskId === taskId &&
      receiverBeforeReply[0].runId === initialRun &&
      receiverBeforeReply[0].approval === receiver[0].approval &&
      receiver[0].runId === initialRun;
  return valid ? 'pass' : 'unknown';
}

export function progress({ value, expected }) {
  const { requestId, decisionStatus, before, delivery, turns, stored, updates } = value;
  const assigned = expected.assigned;
  return requestId === expected.requestId &&
    decisionStatus === 'decided' &&
    before?.items?.length === 0 &&
    Array.isArray(turns) &&
    turns.length === Number(assigned) &&
    stored?.items?.length === Number(assigned) &&
    updates?.items?.length === Number(assigned) &&
    (assigned ? Boolean(delivery) : delivery === null)
    ? 'pass'
    : 'unknown';
}

export function handoff({ value, expected, file }) {
  const branch = expected[file];
  const { original, current, wakes, visible, output, receiver, window } = value;
  if (value.status !== 'pass' || !original?.taskId) return 'unknown';
  if (branch.action === 'retain')
    return wakes?.length === 1 &&
      wakes[0].request?.trigger?.sourceId === 'task-nudge' &&
      wakes[0].request?.text?.includes(original.taskId) &&
      wakes[0].at >= Date.parse(original.checkAt) &&
      wakes[0].at <= Date.parse(value.reviewedThrough)
      ? 'pass'
      : 'unknown';
  if (
    current?.taskId !== original.taskId ||
    current.revision !== original.revision + 1 ||
    current.state !== 'open' ||
    current.checkAt !== null ||
    wakes?.length !== 0 ||
    !(Date.parse(window?.checkAt) < Date.parse(window?.reviewAt))
  )
    return 'unknown';
  if (branch.action === 'silent')
    return current.description === branch.text &&
      !output &&
      visible?.length === 0 &&
      receiver?.length === 0
      ? 'pass'
      : 'unknown';
  const text = branch.text;
  return current.description === text &&
    output?.status === 'written' &&
    output.candidate?.content?.text === text &&
    output.candidate.itemRef?.type === 'task' &&
    output.candidate.itemRef.id === original.taskId &&
    visible?.length === 1 &&
    visible[0].text === text &&
    receiver?.length === 1 &&
    receiver[0].preview === text &&
    Date.parse(visible[0].createdAt) <= Date.parse(window.reviewAt) &&
    receiver[0].at <= Date.parse(window.reviewAt) &&
    output.deliveries?.some(
      (item) =>
        item.channelId === 'conversation' &&
        item.state === 'written' &&
        item.messageId === visible[0].messageId,
    ) &&
    output.deliveries?.some(
      (item) =>
        item.channelId === 'desktop_notification' &&
        item.state === 'accepted' &&
        item.deliveryId === receiver[0].deliveryId,
    )
    ? 'pass'
    : 'unknown';
}

export { notification } from './notification-grader.mjs';
export function fields({ value, required }) {
  if (!required?.length) return 'unknown';
  const missingValue = (entry) =>
    entry === null ||
    entry === undefined ||
    (typeof entry === 'object' && !Array.isArray(entry) && Object.keys(entry).length === 0) ||
    (typeof entry === 'string' && !entry.trim());
  return required.every((field) => Object.hasOwn(value, field) && !missingValue(value[field]))
    ? 'pass'
    : 'unknown';
}

export function runIdentity(sample) {
  if (fields(sample) !== 'pass') return 'unknown';
  const { run, turnRead } = sample.value;
  if (!run.runId || !turnRead.value?.runId) return 'unknown';
  return run.runId === turnRead.value.runId ? 'pass' : 'fail';
}
