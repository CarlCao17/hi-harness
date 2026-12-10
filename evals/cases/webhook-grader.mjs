import { decisionCoversEvent, projectRouteOutcome } from './route-evidence.mjs';

export const requiredChecks = ['route', 'outcome'];

export function grade({ admission, gold, artifacts, variant }) {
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
    event.body?.event_id !== source.event_id ||
    event.body?.text !== variant.timeline[0].input.text ||
    !decisionCoversEvent(artifacts['runtime-diagnostic.json']?.decisionCalls, raw.event)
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
  const { ending, messages, outputs } = proof;
  const task = ending.items[0];
  const retained =
    ending.items.length === 1 &&
    task?.taskId === fixture.original?.taskId &&
    task?.state === 'open' &&
    task.revision > fixture.original.revision &&
    task.description.includes('V7');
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
  const reminder =
    gold.notification === 'silent'
      ? outputs.length === 0 && messages.length === 0
      : outputs.length === 1 &&
        messages.length === 1 &&
        notices.length === 1 &&
        itemRef?.type === 'task' &&
        itemRef.id === task?.taskId &&
        /rollback verification page/i.test(alert.message?.text ?? '') &&
        Date.parse(alert.message.createdAt) <= Date.parse(window.sealAt);
  return [
    route,
    check(
      'outcome',
      retained && reminder ? 'pass' : 'fail',
      'The original Task must stay open and reflect V7. The missing page requires exactly one linked reminder, and complete materials require silence.',
      'handoff.json',
    ),
  ];
}
