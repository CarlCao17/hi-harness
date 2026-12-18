export const revision = 1;

export function grade(observation, check, params = {}) {
  const {
    before = [],
    run,
    taskTools = [],
    tasks = [],
    marker,
    goalId,
    mainNotified,
  } = observation;
  const isEdit = before.length === 1;
  const original = before[0];
  const target = tasks[0];
  const expectedVersion = params.version ?? 'V7';
  const expectedItem = params.item ?? 'R-42';

  const runSucceeded = Boolean(run?.runId && run.status === 'succeeded' && observation.onTime);

  if (check.stage === 'goal-run') {
    if (!run?.endedAt) return { observed: null, reason: 'run_incomplete' };
    return {
      observed: runSucceeded,
      evidence: [run.runId],
    };
  }

  const writes = taskTools.filter(
    ({ name, accepted }) => accepted && ['tasks_create', 'tasks_edit'].includes(name),
  );
  const expectedTool = isEdit ? 'tasks_edit' : 'tasks_create';
  const toolMatched =
    writes.length === 1 &&
    writes[0].name === expectedTool &&
    Boolean(writes[0].taskId) &&
    writes[0].taskId === target?.taskId &&
    writes[0].revision === target?.revision;

  if (check.stage === 'task-tool') {
    if (!run?.endedAt) return { observed: null, reason: 'run_incomplete' };
    return {
      observed: toolMatched,
      duplicates: Math.max(0, writes.length - 1),
      evidence: [writes[0]?.callId ?? run.runId],
    };
  }

  const versionLines = (target?.description ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('Current materials version:'));
  const taskMatched =
    tasks.length === 1 &&
    target?.goalId === goalId &&
    target?.worker === 'agent' &&
    target?.state === 'open' &&
    target?.title?.includes(expectedItem) &&
    Boolean(marker && target?.description?.includes(marker)) &&
    versionLines.length === 1 &&
    versionLines[0] === 'Current materials version: ' + expectedVersion &&
    target?.revision === (isEdit ? original.revision + 1 : 1) &&
    (!isEdit || target.taskId === original.taskId) &&
    !mainNotified;

  return {
    observed: Boolean(runSucceeded && toolMatched && taskMatched),
    duplicates: Math.max(0, tasks.length - 1),
    evidence: [target?.taskId ?? goalId ?? 'goal-task'],
  };
}
