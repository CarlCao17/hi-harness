import { decisionCoversEvent, projectRouteOutcome } from './route-evidence.mjs';

export const requiredChecks = ['assignment', 'restatement', 'handoff'];

export function grade({ admission, artifacts, gold, variant }) {
  const proof = artifacts['triage.json'];
  if (!proof) return [];
  const { window, expected, calls, events } = proof;
  return variant.timeline.flatMap(({ eventKey, input }) => {
    const found = events.find((entry) => entry.eventKey === eventKey);
    if (!found) return [];
    const { receipt, raw } = found;
    const event = raw.event?.received?.event;
    const outcome = projectRouteOutcome(
      raw,
      expected,
      {
        admission,
        receipts: [receipt],
        window: { ...window, t0: receipt.receivedAt },
      },
      'triage.json',
    );
    const target = gold.targets[eventKey];
    const matched =
      target === null
        ? outcome?.turns.length === 0
        : outcome?.turns.length === 1 &&
          outcome.turns[0].conversationId === expected[target] &&
          Date.parse(outcome.turns[0].acceptedAt) <= Date.parse(window.deadlineAt);
    const complete =
      outcome &&
      event?.body?.text === input.text &&
      decisionCoversEvent(calls, raw.event) &&
      Object.values(outcome.coverage).every(({ state }) => state === 'complete');
    return [
      {
        id: eventKey,
        verdict: complete ? (matched ? 'pass' : 'fail') : 'unknown',
        reason:
          target === null
            ? 'The unchanged restatement must not start a Turn.'
            : 'The Goal must accept new work once.',
        refs: [{ path: 'triage.json', pointer: '' }],
      },
    ];
  });
}
