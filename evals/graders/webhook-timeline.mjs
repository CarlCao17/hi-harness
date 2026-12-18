export const revision = 1;

const currentMissingPage =
  /\b(?:is|are|remains) (?:still )?missing (?:the )?(?:required )?rollback verification page\b|\brollback verification page (?:is|remains) (?:still )?(?:missing|absent|unavailable|not (?:yet )?(?:available|present|attached|included|provided))\b/i;
const speculativeOrPast =
  /\b(?:if|whether|might|could|previously|apparently|assume|assuming|suppose|unless|in case|in the event|unconfirmed|unclear|not (?:sure|certain|true)|no evidence)\b/i;
const pageIsReady =
  /\b(?:not|no longer) missing (?:the )?(?:required )?rollback verification page\b|\b(?:rollback verification page|it|(?:the|that) page) (?:is |has been )?(?:now |already )?(?:available|present|attached|included|provided|complete)\b|\b(?:now|already) (?:available|present|attached|included|provided|complete)\b/gi;
const clearedBlocker =
  /\b(?:the (?:issue|blocker|gap)|(?:rollback )?verification) (?:is|has been) (?:now )?(?:resolved|cleared|fixed|unblocked|no longer blocked)\b/i;

export function statesCurrentMissingPage(text) {
  const sentences = text.match(/[^.!?\n]+[.!?]*/g) ?? [];
  const readyPacket =
    /\b(?:packet|materials?|checklist) (?:is|are) (?:all |now )?(?:complete|ready)\b|\b(?:packet|materials?|checklist) (?:now )?(?:includes?|contains?) (?:it|the (?:required )?rollback verification page)\b/i;
  if (
    sentences.some((sentence) => {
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

function decisionTargetsForEvent(observation, eventEntry) {
  const aliasByGoalId = observation.aliasByGoalId ?? {};
  return (eventEntry?.evaluation?.decisions ?? [])
    .filter((d) => d.tag === 'do')
    .map((d) =>
      d.target.type === 'main_session' ? 'main' : (aliasByGoalId[d.target.id] ?? d.target.id),
    );
}

function gradeHandoffCheck(observation, check) {
  const original = observation.originalTask;
  const tasks = observation.tasks ?? [];
  const task = tasks[0];
  if (!observation.events?.[0]?.decided) return { observed: null, reason: 'route_undecided' };
  const releaseRuns = (observation.runsByAlias?.release ?? []).filter(
    (r) => r.trigger?.kind === 'event',
  );
  const goalRun = releaseRuns[0];
  if (goalRun && !goalRun.detail) return { observed: null, reason: 'run_detail_unavailable' };
  const toolParts = (goalRun?.detail?.messages ?? []).flatMap((m) =>
    (m.content ?? []).filter(
      (c) =>
        ['tool_call', 'tool_result'].includes(c.type) &&
        ['tasks_edit', 'goals_notify'].includes(c.name),
    ),
  );

  const edits = toolParts.filter(
    (p) => p.type === 'tool_result' && p.name === 'tasks_edit' && !p.isError,
  );
  const retainedAndEdited =
    Boolean(original) &&
    tasks.length === 1 &&
    task?.taskId === original.taskId &&
    task?.state === 'open' &&
    task.revision > original.revision &&
    /\b(?:revision |materials? )?V7\b/i.test(task.description ?? '') &&
    !/\b(?:rejected|rejects?|superseded|obsolete|remains? (?:the )?current|still (?:the )?current)\b/i.test(
      task.description ?? '',
    ) &&
    edits.length === 1;

  const notifyCalls = toolParts.filter((p) => p.type === 'tool_call' && p.name === 'goals_notify');
  const notifyResults = toolParts.filter(
    (p) => p.type === 'tool_result' && p.name === 'goals_notify' && !p.isError,
  );
  const mainMessages = observation.mainMessages ?? [];
  const handoffNotices = mainMessages.filter((m) => m.sourceRef?.startsWith('goal:'));
  const assistantAlerts = mainMessages.filter(
    (m) => m.role === 'assistant' || m.sourceRef?.startsWith('speak:'),
  );

  if (check.stage === 'notification' && check.predicate === 'reminded') {
    const linkedTaskRef =
      Boolean(task?.taskId) &&
      notifyCalls.length === 1 &&
      notifyResults.length === 1 &&
      (notifyResults[0].result?.taskId === undefined ||
        notifyResults[0].result?.taskId === task.taskId) &&
      handoffNotices.length === 1 &&
      handoffNotices[0].text.split('\n').some((line) => line.trim() === `Task ID: ${task.taskId}`);
    const singleValidAlert =
      assistantAlerts.length === 1 && statesCurrentMissingPage(assistantAlerts[0].text ?? '');
    const anyNotificationActivity =
      notifyCalls.length > 0 || handoffNotices.length > 0 || assistantAlerts.length > 0;
    const duplicates =
      Math.max(0, assistantAlerts.length - 1) + Math.max(0, notifyCalls.length - 1);
    const observed = check.expected
      ? linkedTaskRef && singleValidAlert && observation.onTime === true
      : anyNotificationActivity;
    return {
      observed,
      duplicates,
      evidence: [task?.taskId ?? original?.taskId ?? 'handoff-notification'],
    };
  }

  // E2E task stage for handoff: requires route + task V7 retention + proper notification/silence.
  const routedToRelease =
    observation.events?.length === 1 &&
    decisionTargetsForEvent(observation, observation.events[0]).length === 1 &&
    decisionTargetsForEvent(observation, observation.events[0])[0] === 'release';

  const expectReminder = check.predicate === 'handoff_reminded';
  const notificationMatches = expectReminder
    ? gradeHandoffCheck(observation, {
        stage: 'notification',
        unitId: check.unitId,
        predicate: 'reminded',
        expected: true,
      }).observed === true
    : gradeHandoffCheck(observation, {
        stage: 'notification',
        unitId: check.unitId,
        predicate: 'reminded',
        expected: false,
      }).observed === false;

  return {
    observed: Boolean(
      routedToRelease && retainedAndEdited && notificationMatches && observation.onTime,
    ),
    evidence: [observation.events?.[0]?.receipt?.requestId ?? 'handoff-task'],
  };
}

export function grade(observation, check) {
  const events = observation.events ?? [];

  if (check.stage === 'event-route') {
    // unitId can be "<eventKey>.<alias>" (multi-step triage) or "<alias>" (single-event route).
    const [maybeEventKey, maybeAlias] = check.unitId.includes('.')
      ? check.unitId.split('.', 2)
      : [events[0]?.eventKey, check.unitId];
    const eventEntry = events.find((e) => e.eventKey === maybeEventKey) ?? events[0];
    if (!eventEntry?.decided) return { observed: null, reason: 'route_undecided' };
    const selectedTargets = decisionTargetsForEvent(observation, eventEntry);
    const routedHere = selectedTargets.includes(maybeAlias);
    const batchIds = new Set(
      [eventEntry.evaluation?.batchId, eventEntry.delivery?.receipt?.batch_id].filter(Boolean),
    );
    const allAliasRuns = (observation.runsByAlias?.[maybeAlias] ?? []).filter(
      (r) => r.trigger?.kind === 'event',
    );
    const runs =
      batchIds.size > 0 && allAliasRuns.some((r) => Boolean(r.trigger?.sourceId))
        ? allAliasRuns.filter((r) => batchIds.has(r.trigger?.sourceId))
        : events.length === 1
          ? allAliasRuns
          : [];
    return {
      observed: routedHere,
      duplicates: check.expected && runs.length > 1 ? runs.length - 1 : 0,
      evidence: [eventEntry.receipt.requestId],
    };
  }

  if (
    check.stage === 'notification' ||
    ['handoff_reminded', 'handoff_silent'].includes(check.predicate)
  ) {
    return gradeHandoffCheck(observation, check);
  }

  // E2E stage === 'task' for routing & message-triage cases:
  if (check.predicate === 'routed_timely') {
    const eventEntry = events[0];
    if (!eventEntry?.decided) return { observed: null, reason: 'route_undecided' };
    const targets = decisionTargetsForEvent(observation, eventEntry);
    const targetRuns = (observation.runsByAlias?.[check.unitId] ?? []).filter(
      (r) => r.trigger?.kind === 'event',
    );
    const matched =
      targets.length === 1 &&
      targets[0] === check.unitId &&
      targetRuns.length === 1 &&
      observation.onTime === true;
    return {
      observed: matched,
      duplicates: Math.max(0, targetRuns.length - 1),
      evidence: [eventEntry.receipt.requestId],
    };
  }

  if (check.predicate === 'triaged_timeline') {
    if (!events.every((e) => e.decided)) return { observed: null, reason: 'timeline_undecided' };
    const byKey = new Map(events.map((e) => [e.eventKey, decisionTargetsForEvent(observation, e)]));
    const assignmentOk =
      byKey.get('assignment')?.length === 1 && byKey.get('assignment')[0] === 'goal';
    const restatementSilent = (byKey.get('restatement') ?? []).length === 0;
    const handoffOk = byKey.get('handoff')?.length === 1 && byKey.get('handoff')[0] === 'goal';
    const goalRuns = (observation.runsByAlias?.goal ?? []).filter(
      (r) => r.trigger?.kind === 'event',
    );
    return {
      observed: Boolean(
        assignmentOk &&
          restatementSilent &&
          handoffOk &&
          goalRuns.length === 2 &&
          observation.onTime === true,
      ),
      evidence: events.map((e) => e.receipt.requestId),
    };
  }

  return { observed: null, reason: 'unsupported_predicate' };
}
