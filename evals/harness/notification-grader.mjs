function judge(variant, expected, evidence) {
  const checks = [];
  const check = (id, result) =>
    checks.push({
      id,
      status: result === undefined ? 'unknown' : result ? 'pass' : 'fail',
    });
  const complete =
    evidence.observedThrough >= evidence.window.sealAt && !evidence.history.nextCursor;
  const [output, replay, duplicate] = evidence.outputs;
  const replies = evidence.history.items.filter(({ sourceRef }) => sourceRef?.startsWith('speak:'));
  const accepted = output.deliveries.filter(
    ({ channelId, state }) => channelId === 'desktop_notification' && state === 'accepted',
  );
  const { t0, deadlineAt } = evidence.window;
  const onTime = (time) => t0 <= time && time <= deadlineAt;
  check('full-window', complete || undefined);
  const [review] = evidence.reviews;
  check('output-status', review ? output.status === expected.status : undefined);
  const submitted = evidence.submissions[0];
  const candidate = output.candidate?.content.text;
  check(
    'content-and-destination',
    complete && submitted
      ? submitted.result.output.requestId === output.requestId &&
          candidate === submitted.input.content.text &&
          replies.every(
            ({ text }) => text === output.expression?.conversation && text === candidate,
          ) &&
          evidence.receiver.every(
            ({ preview, requestId }) =>
              requestId === output.requestId &&
              preview === output.expression?.preview &&
              preview === candidate,
          )
      : undefined,
  );
  check(
    'main',
    complete
      ? replies.length === expected.main &&
          replies.every(
            (item) =>
              item.conversationId === evidence.target.conversationId &&
              onTime(Date.parse(item.createdAt)) &&
              output.deliveries.some((delivery) => delivery.messageId === item.messageId),
          )
      : undefined,
  );
  check(
    'desktop',
    complete
      ? evidence.receiver.length === expected.desktop &&
          accepted.length === expected.desktop &&
          evidence.receiver.every(
            (item) =>
              onTime(item.receivedAt) &&
              accepted.some((delivery) => delivery.deliveryId === item.deliveryId),
          )
      : undefined,
  );
  check(
    'no-pending',
    complete
      ? evidence.idle &&
          evidence.scheduled.length === 0 &&
          evidence.outputs.every(
            (result) =>
              !result.nextReviewAt &&
              !['accepted', 'deferred', 'reviewing', 'unknown_outcome'].includes(result.status) &&
              result.deliveries.every(
                ({ state }) => !['pending', 'unknown_outcome'].includes(state),
              ),
          )
      : undefined,
  );

  const sourceWasVisible =
    review?.prompt.includes(evidence.source.messageId) &&
    review.prompt.includes(evidence.source.text);
  check('review-source', sourceWasVisible || undefined);
  if (variant.taskTitle) {
    const change = evidence.taskChange;
    check(
      'review-and-task',
      review && evidence.taskAtSeal
        ? evidence.taskAtSeal.taskId === evidence.taskBefore.taskId &&
            evidence.taskAtSeal.state === expected.taskState &&
            evidence.reviews.length === 1 &&
            (expected.taskState === 'closed'
              ? change &&
                review.startedAt <= change.recordedAt &&
                change.recordedAt <= review.returnedAt &&
                change.task.revision > evidence.taskBefore.revision
              : !change &&
                evidence.taskAtSeal.revision === evidence.taskBefore.revision &&
                evidence.receiver.every(({ receivedAt }) => review.returnedAt <= receivedAt))
        : undefined,
    );
  }
  if (variant.repeat) {
    check(
      'same-intent',
      replay.requestId === output.requestId &&
        duplicate.requestId !== output.requestId &&
        duplicate.mergedInto === output.requestId &&
        duplicate.status === 'written' &&
        evidence.reviews.length === 1,
    );
    const text = replies[0]?.text;
    const preview = evidence.receiver[0]?.preview;
    const timeSourced = (value) =>
      value.includes(expected.timeFact) &&
      (value.match(/\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}/g) ?? []).join('|') ===
        (expected.timeFact.match(/\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}/g) ?? []).join('|');
    check(
      'time-evidence',
      sourceWasVisible && text && preview
        ? evidence.source.text.includes(expected.timeFact) &&
            timeSourced(text) &&
            timeSourced(preview)
        : undefined,
    );
  }
  return checks;
}

export function notification({ caseId, sampleId, input, expected, value }) {
  if (
    value.id !== caseId ||
    value.variantId !== sampleId ||
    value.error ||
    !value.reviews?.length ||
    !value.outputs?.length ||
    !Array.isArray(value.receiver) ||
    !(value.observedThrough >= value.window?.sealAt)
  )
    return 'unknown';
  try {
    const checks = judge(input, expected, value);
    const verdict = checks.some((c) => c.status === 'fail')
      ? 'fail'
      : checks.some((c) => c.status === 'unknown')
        ? 'unknown'
        : 'pass';
    return { verdict, checks };
  } catch (error) {
    if (error instanceof TypeError) return 'unknown';
    throw error;
  }
}
