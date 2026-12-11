import assert from 'node:assert/strict';

const outcomePath = 'goal-outcome.json';
const runRefs = [
  [outcomePath, '/runs'],
  [outcomePath, '/work'],
  ['receipt.json', '/message'],
];
const taskRefs = [
  ['fixture.json', '/before'],
  [outcomePath, '/tasks'],
  [outcomePath, '/gatewayTasks'],
];

export const requiredChecks = ['goal_run', 'task_outcome', 'task_tool'];

export function validateCase(definition) {
  for (const { timeline, seedTask, gold } of definition.variants) {
    assert.equal(timeline.length, 1, 'Expected one Goal message per variant');
    assert.equal(typeof seedTask, 'boolean');
    assert.equal(gold.action, seedTask ? 'edit' : 'create');
    assert.match(gold.version, /^V[0-9]+$/);
    assert.ok(timeline[0].input.text.includes('{{MARKER}}'), 'Missing per-Trial change reference');
  }
}

function check(id, verdict, reason, evidence) {
  return {
    id,
    verdict,
    reason,
    refs: evidence.map(([path, pointer]) => ({ path, pointer })),
  };
}

function taskFacts(tasks) {
  return tasks
    .map((task) =>
      [
        'taskId',
        'goalId',
        'conversationId',
        'revision',
        'worker',
        'state',
        'title',
        'description',
        'updatedAt',
      ].map((key) => task[key]),
    )
    .sort((a, b) => a[0].localeCompare(b[0]));
}

export function grade({ artifacts, gold, variant, closedAt }) {
  const fixture = artifacts['fixture.json'];
  const receipt = artifacts['receipt.json'];
  const outcome = artifacts[outcomePath];
  if (!fixture || !receipt || !outcome) return [];

  const { before, conversationId, goalId, marker } = fixture;
  const { message, window } = receipt;
  const { work, runs, tasks, gatewayTasks, sealedAt } = outcome;
  const edit = gold.action === 'edit';
  const [original] = before;
  const [turn] = work;
  const [run] = runs;
  const [target] = tasks;
  const sealed =
    Date.parse(window.sealAt) <= Date.parse(sealedAt) &&
    Date.parse(sealedAt) <= Date.parse(closedAt);
  const validFixture =
    before.length === Number(edit) && before.every((task) => task.goalId === goalId);
  const source = Date.parse(message.createdAt);
  const started = Date.parse(run?.startedAt);
  const ended = Date.parse(run?.endedAt);
  const deadline = Date.parse(window.deadlineAt);
  const messageMatches =
    receipt.conversationId === conversationId &&
    message.text === variant.timeline[0].input.text.replace('{{MARKER}}', marker);
  const joined =
    messageMatches &&
    run?.runId &&
    turn?.runId === run.runId &&
    run.conversationId === conversationId &&
    run.trigger?.kind === 'human' &&
    run.trigger.messageId === message.id &&
    turn.messageId === message.id &&
    turn.clientMessageId === message.clientMessageId &&
    source <= started &&
    started <= ended &&
    ended <= Date.parse(sealedAt);
  const success = sealed && joined && run.status === 'succeeded' && turn.state === 'succeeded';
  const duplicateOrWrongTarget =
    work.length > 1 ||
    runs.length > 1 ||
    work.some((entry) => entry.conversationId !== conversationId);
  const knownRunFailure =
    sealed && joined && ['failed', 'cancelled'].includes(run.status) && turn.state === run.status;
  const runVerdict =
    duplicateOrWrongTarget || knownRunFailure || (success && ended > deadline)
      ? 'fail'
      : success
        ? 'pass'
        : 'unknown';

  const stable = JSON.stringify(taskFacts(tasks)) === JSON.stringify(taskFacts(gatewayTasks));
  const versionLines = (target?.description ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('Current materials version:'));
  const updated = Date.parse(target?.updatedAt);
  const matchesTask =
    tasks.length === 1 &&
    target.goalId === goalId &&
    target.conversationId === null &&
    target.worker === 'agent' &&
    target.state === 'open' &&
    target.title.includes(gold.item) &&
    target.description.includes(marker) &&
    versionLines.length === 1 &&
    versionLines[0] === 'Current materials version: ' + gold.version &&
    target.revision === (edit ? original?.revision + 1 : 1) &&
    (!edit || target.taskId === original?.taskId) &&
    started <= updated &&
    updated <= ended &&
    updated <= deadline;
  const extraOrReplaced =
    tasks.length > 1 ||
    tasks.some((task) => task.goalId !== goalId) ||
    (edit && tasks.some((task) => task.taskId !== original?.taskId));
  const taskVerdict =
    sealed && validFixture && stable && (success || extraOrReplaced)
      ? matchesTask && !extraOrReplaced
        ? 'pass'
        : 'fail'
      : 'unknown';

  const expectedTool = edit ? 'tasks_edit' : 'tasks_create';
  const writes = (run?.taskTools ?? []).filter(
    ({ name, accepted }) => accepted && ['tasks_create', 'tasks_edit'].includes(name),
  );
  const wrongWrite = writes.length > 1 || writes.some(({ name }) => name !== expectedTool);
  const [write] = writes;
  const matchedReceipt =
    write?.taskId && write.taskId === target?.taskId && write.revision === target.revision;
  const toolVerdict =
    joined && wrongWrite
      ? 'fail'
      : success && stable && writes.length === 0 && !matchesTask
        ? 'fail'
        : success && matchesTask && matchedReceipt
          ? 'pass'
          : 'unknown';

  return [
    check(
      'goal_run',
      runVerdict,
      'Match the submitted message to one timely Goal Run and persisted Turn.',
      runRefs,
    ),
    check(
      'task_outcome',
      taskVerdict,
      'Exactly one open agent Task must contain the new version and change reference, with the original identity retained on edit.',
      taskRefs,
    ),
    check(
      'task_tool',
      toolVerdict,
      'One successful Task write must match the persisted Task identity and revision.',
      [
        [outcomePath, '/runs'],
        [outcomePath, '/tasks'],
      ],
    ),
  ];
}
