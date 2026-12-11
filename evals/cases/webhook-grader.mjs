import { decisionCoversEvent, projectRouteOutcome } from './route-evidence.mjs';

export const requiredChecks = ['route', 'outcome'];

const currentMissingPage =
  /\b(?:is|are|remains) (?:still )?missing (?:the )?(?:required )?rollback verification page\b|\brollback verification page (?:is|remains) (?:still )?(?:missing|absent|unavailable|not (?:yet )?(?:available|present|attached|included|provided))\b/i;
const speculativeOrPast =
  /\b(?:if|whether|might|could|previously|apparently|assume|assuming|suppose|unless|in case|in the event|unconfirmed|unclear|not (?:sure|certain|true)|no evidence)\b/i;
const pageIsReady =
  /\b(?:not|no longer) missing (?:the )?(?:required )?rollback verification page\b|\b(?:rollback verification page|it|(?:the|that) page) (?:is |has been )?(?:now |already )?(?:available|present|attached|included|provided|complete)\b|\b(?:now|already) (?:available|present|attached|included|provided|complete)\b/gi;
const clearedBlocker =
  /\b(?:the (?:issue|blocker|gap)|(?:rollback )?verification) (?:is|has been) (?:now )?(?:resolved|cleared|fixed|unblocked|no longer blocked)\b/i;

function statesCurrentMissingPage(text) {
  const sentences = text.match(/[^.!?\n]+[.!?]*/g) ?? [];
  const readyPacket =
    /\b(?:packet|materials?|checklist) (?:is|are) (?:all |now )?(?:complete|ready)\b|\b(?:packet|materials?|checklist) (?:now )?(?:includes?|contains?) (?:it|the (?:required )?rollback verification page)\b/i;
  if (
    sentences.some((sentence) => {
      // A request to recheck later is not evidence that the prerequisite is ready now.
      const present = sentence.split(/\b(?:until|once|when|if|after)\b/i)[0];
      const resumed = sentence
        .split(/\b(?:but|however|correction)\b/i)
        .slice(1)
        .join(' ');
      return [present, resumed].some(
        (clause) =>
          [...clause.matchAll(pageIsReady)].length > 0 ||
          readyPacket.test(clause) ||
          clearedBlocker.test(clause),
      );
    })
  )
    return false;
  return sentences.some(
    (sentence) =>
      !sentence.includes('?') &&
      currentMissingPage.test(sentence) &&
      !speculativeOrPast.test(sentence),
  );
}

export function grade({ admission, definition, gold, artifacts, variant }) {
  const ingress = artifacts['ingress.json'];
  const fixture = artifacts['fixture.json'];
  const raw = artifacts['route-evidence.json'];
  if (!ingress || !fixture || !raw) return [];
  const { receipt, window, source } = ingress;
  const outcome = projectRouteOutcome(
    raw,
    fixture.expected,
    {
      admission,
      receipts: [receipt],
      window,
    },
    'route-evidence.json',
  );
  const event = raw.event?.received?.event;
  if (
    !outcome ||
    !event ||
    source.text !== variant.timeline[0].input.text ||
    event.body?.event_id !== source.event_id ||
    event.body?.text !== variant.timeline[0].input.text ||
    !decisionCoversEvent(artifacts['runtime-diagnostic.json']?.decisionCalls, raw.event)
  )
    return [];
  const frozen = variant.window ?? definition.window;
  const receivedAt = Date.parse(raw.event.received.receive_timestamp);
  if (
    receivedAt !== Date.parse(receipt.receivedAt) ||
    receivedAt !== Date.parse(window.t0) ||
    receivedAt + frozen.deadlineAfterReceiptMs !== Date.parse(window.deadlineAt) ||
    receivedAt + frozen.sealAfterReceiptMs !== Date.parse(window.sealAt)
  )
    return [];
  const turn = outcome.turns[0];
  const routeMatches =
    outcome.turns.length === 1 &&
    turn.conversationId === fixture.expected[gold.targetAlias] &&
    Date.parse(turn.acceptedAt) <= Date.parse(window.deadlineAt);
  const complete = Object.values(outcome.coverage).every(({ state }) => state === 'complete');
  const check = (id, verdict, reason, path) => ({
    id,
    verdict,
    reason,
    refs: [{ path, pointer: '' }],
  });
  const route = check(
    'route',
    !complete ? 'unknown' : routeMatches ? 'pass' : 'fail',
    'One timely receipt for the expected Goal, with no duplicate or incorrect routing.',
    'route-evidence.json',
  );
  if (gold.notification === undefined)
    return [
      route,
      check(
        'outcome',
        route.verdict,
        'Public Webhook receipt matches the frozen input.',
        'ingress.json',
      ),
    ];

  const proof = artifacts['handoff.json'];
  if (!proof || proof.ending.nextCursor) return [route];
  const verdict = gradeHandoff({ proof, turn, window, fixture, gold });
  return [
    route,
    check(
      'outcome',
      verdict,
      'The original Task must stay open and reflect V7. The missing page requires exactly one linked reminder, and complete materials require silence.',
      'handoff.json',
    ),
  ];
}

export function gradeHandoff({ proof, turn, window, fixture, gold }) {
  const { ending, messages, outputs, notifications, toolParts, goalRunId } = proof;
  if (!goalRunId || !notifications || !toolParts) return 'unknown';
  const task = ending.items[0];
  const taskUpdatedAt = Date.parse(task?.updatedAt);
  const acceptedAt = Date.parse(turn?.acceptedAt);
  const deadline = Date.parse(window.deadlineAt);
  const retained =
    ending.items.length === 1 &&
    task?.taskId === fixture.original?.taskId &&
    task?.state === 'open' &&
    task.revision > fixture.original.revision &&
    /\b(?:revision |materials? )?V7\b/i.test(task.description ?? '') &&
    !/\b(?:rejected|rejects?|superseded|obsolete|remains? (?:the )?current|still (?:the )?current)\b/i.test(
      task.description ?? '',
    ) &&
    Date.parse(window.t0) <= acceptedAt &&
    acceptedAt <= taskUpdatedAt &&
    taskUpdatedAt <= Date.parse(window.sealAt);
  const notices = outputs.flatMap((output) =>
    (output.deliveries ?? [])
      .filter(({ channelId, state }) => channelId === 'conversation' && state === 'written')
      .map((delivery) => ({
        output,
        message: messages.find(({ messageId }) => messageId === delivery.messageId),
      })),
  );
  const alert = notices[0];
  const itemRef = (alert?.output.input ?? alert?.output.candidate)?.itemRef;
  const edits = toolParts.filter(
    (part) => part.type === 'tool_result' && part.name === 'tasks_edit' && !part.isError,
  );
  const edit = edits[0];
  const editCalls = toolParts.filter(
    (part) =>
      part.type === 'tool_call' && part.name === 'tasks_edit' && part.callId === edit?.callId,
  );
  let editInput;
  try {
    editInput = JSON.parse(editCalls[0]?.arguments);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const matchedEdit =
    edits.length === 1 &&
    editCalls.length === 1 &&
    typeof edit.callId === 'string' &&
    edit.callId.length > 0 &&
    toolParts.indexOf(editCalls[0]) < toolParts.indexOf(edit) &&
    editInput?.taskId === fixture.original?.taskId &&
    editInput?.expectedRevision === fixture.original?.revision &&
    editInput?.patch?.description === task?.description &&
    edit.result?.taskId === task?.taskId &&
    edit.result?.revision === task?.revision &&
    edit.result?.goalId === task?.goalId;
  const notifyCalls = toolParts.filter(
    ({ type, name }) => type === 'tool_call' && name === 'goals_notify',
  );
  const notify = notifyCalls[0];
  const notice = notifications[0];
  const linkedHandoff =
    matchedEdit &&
    typeof notify?.callId === 'string' &&
    toolParts.indexOf(edit) < toolParts.indexOf(notify) &&
    toolParts.some(
      (part) =>
        part.type === 'tool_result' &&
        part.name === 'goals_notify' &&
        part.callId === notify.callId &&
        toolParts.indexOf(part) > toolParts.indexOf(notify) &&
        !part.isError &&
        part.result?.messageId === notice?.messageId &&
        part.result?.taskId === task?.taskId,
    ) &&
    typeof task?.taskId === 'string' &&
    notice?.text.split('\n').some((line) => line.trim() === `Task ID: ${task.taskId}`) &&
    notice.conversationId === fixture.expected.main &&
    alert?.output.origin?.conversationId === fixture.expected.main &&
    alert.message?.conversationId === fixture.expected.main &&
    alert.message.sourceRef === `speak:${fixture.expected.main}:${alert.output.origin.runId}` &&
    alert?.output.origin?.trigger?.kind === 'session' &&
    alert.output.origin.trigger.runId === goalRunId;
  const notifiedAt = Date.parse(notice?.createdAt);
  const requestedAt = Date.parse(alert?.output.createdAt);
  const writtenAt = Date.parse(alert?.message?.createdAt);
  const writtenText = alert?.message?.text ?? '';
  const reminder =
    gold.notification === 'silent'
      ? outputs.length === 0 &&
        messages.length === 0 &&
        notifications.length === 0 &&
        notifyCalls.length === 0
      : notifyCalls.length === 1 &&
        notifications.length === 1 &&
        linkedHandoff &&
        outputs.length === 1 &&
        messages.length === 1 &&
        notices.length === 1 &&
        itemRef?.type === 'task' &&
        itemRef.id === task?.taskId &&
        statesCurrentMissingPage(writtenText) &&
        taskUpdatedAt <= notifiedAt &&
        notifiedAt <= requestedAt &&
        requestedAt <= writtenAt &&
        writtenAt <= deadline;
  return retained && matchedEdit && reminder ? 'pass' : 'fail';
}
