import { ApplicationError, type RequestContext, type ToolOrigin } from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import type { SqliteStorageHandle } from '@hi-harness/storage';

/** Hand a Goal update to its home conversation: wake it now, or hold it for its next Agent loop. */
export async function notifyGoal(
  dependencies: {
    storage: Pick<SqliteStorageHandle, 'goals' | 'tasks'>;
    conversations: Pick<ConversationService, 'get' | 'deliver' | 'getRecordedRun'>;
  },
  context: RequestContext,
  input: {
    summary: string;
    taskId?: string | undefined;
    wake: 'now' | 'next';
    origin: ToolOrigin;
    operationId: string;
  },
) {
  const source = await dependencies.conversations.get(context, input.origin.conversationId);
  if (source.purpose !== 'goal' || !source.goalId)
    throw new ApplicationError('forbidden', 'Only a Goal conversation can send Goal updates');
  const goal = await dependencies.storage.goals.get(context.scope, source.goalId);
  if (!goal || goal.ownerPrincipalId !== context.principalId)
    throw new ApplicationError('not_found', 'Goal not found');
  const unresolvedTask =
    /\btask\s*(?:id\s*:?\s*|\s+)(?:undefined|null)\b|\(\s*(?:undefined|null)\s*\)/i;
  let taskId = input.taskId;
  let summary = input.summary;
  if (taskId === undefined) {
    const run = await dependencies.conversations.getRecordedRun(
      context,
      source.conversationId,
      input.origin.runId,
    );
    const edited = new Set(
      run?.messages.flatMap(({ content }) =>
        content.flatMap((part) => {
          if (
            part.type !== 'tool_result' ||
            part.name !== 'tasks_edit' ||
            part.isError ||
            typeof part.result !== 'object' ||
            part.result === null ||
            !('taskId' in part.result) ||
            typeof part.result.taskId !== 'string'
          )
            return [];
          return [part.result.taskId];
        }),
      ),
    );
    if (edited.size === 1) [taskId] = edited;
    else if (unresolvedTask.test(summary))
      throw new ApplicationError('invalid_request', 'Provide the Task ID for this handoff');
  }
  if (taskId !== undefined) {
    const task = await dependencies.storage.tasks.get(context.scope, taskId);
    if (task?.goalId !== goal.goalId)
      throw new ApplicationError('not_found', 'Task not found in this Goal');
    summary = summary.replace(new RegExp(unresolvedTask, 'gi'), (match) =>
      match.startsWith('(') ? `(${task.taskId})` : `taskId: ${task.taskId}`,
    );
    taskId = task.taskId;
    const reference = `Task ID: ${taskId}`;
    if (!summary.split('\n').some((line) => line.trim() === reference)) summary += `\n${reference}`;
  }
  const home = await dependencies.conversations.get(context, goal.homeConversationId);
  if (home.purpose === 'goal')
    throw new ApplicationError('conflict', 'Goal home must be the main conversation');
  const receipt = await dependencies.conversations.deliver(context, {
    conversationId: home.conversationId,
    clientMessageId: input.operationId,
    text: summary,
    wake: input.wake,
    sourceRef: `goal:${goal.goalId}:${source.conversationId}:${input.origin.runId}`,
    trigger: {
      kind: 'session',
      conversationId: source.conversationId,
      runId: input.origin.runId,
      summary,
    },
  });
  return {
    goalId: goal.goalId,
    conversationId: home.conversationId,
    messageId: receipt.message.messageId,
    ...(taskId && { taskId }),
  };
}
