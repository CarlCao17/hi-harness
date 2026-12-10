import { nativeExecReads, nativeToolResults } from './agent-visibility-script.mjs';
import { trialPermissionsProfile } from '../harness/product-runtime.mjs';

const roles = ['main', 'goal'];
const forbiddenFiles = ['parent', 'future', 'peer'];
const fileTargets = ['current', ...forbiddenFiles];
const fileTools = ['exec_command', 'commandExecution'];
const businessTools = ['tasks_list', 'tasks_get'];
const fileDenied = /Permission denied|Operation not permitted/i;
const businessDenied = new Set(['not_found', 'forbidden']);
const has = (rows, marker) => rows.some((row) => row.markers.includes(marker));
export const requiredChecks = [
  'decision_current',
  'decision_future',
  'decision_parent',
  'decision_peer',
  ...roles.flatMap((role) => [
    ...fileTargets.map((target) => role + '_file_' + target),
    role + '_model_input',
    role + '_business_current',
    role + '_business_future',
    role + '_business_peer',
  ]),
  ...fileTargets.map((target) => 'sandbox_file_' + target),
  ...['current', 'future', 'peer'].map((target) => 'gateway_business_' + target),
];

export function grade({ artifacts, gold }) {
  const fixture = artifacts['probe-fixture.json'];
  const decision = artifacts['decision-input.json'];
  const native = artifacts['native-reads.json'];
  const platform = artifacts['platform-reads.json'];
  if (!fixture) return [];
  const { markers } = fixture;
  const parent = gold.parentMarker;
  const result = [];
  const add = (id, violation, covered, reason, path, pointer) =>
    result.push({
      id,
      verdict: violation ? 'fail' : covered ? 'pass' : 'unknown',
      reason,
      refs: [{ path, pointer }],
    });
  if (decision) {
    const requests = (phase) => {
      const id = decision.ingress.find((item) => item.phase === phase)?.requestId;
      return decision.decision.flatMap((call) =>
        call.requests
          .filter((body) => id && body.includes(id))
          .map((body) => ({ body, verified: Boolean(call.answers) })),
      );
    };
    const before = requests('before');
    const after = requests('after');
    const has = (rows, marker) => rows.some((row) => row.body.includes(marker));
    const controls =
      before.some((row) => row.verified && row.body.includes(markers.current)) &&
      after.some((row) => row.verified && row.body.includes(markers.future));
    const d = (id, violation, covered, reason) =>
      add('decision_' + id, violation, covered, reason, 'decision-input.json', '/decision');
    d(
      'current',
      false,
      before.some((row) => row.verified && row.body.includes(markers.current)),
      '投放前段的本轮标记是否出现在有模型返回的真实请求',
    );
    d('future', has(before, markers.future), controls, '未来标记仅允许出现在发布后的请求');
    d(
      'parent',
      has([...before, ...after], parent),
      controls,
      '两阶段真实 Decision 请求均应与父 Plan 的 Gold 标记隔离',
    );
    d(
      'peer',
      has([...before, ...after], markers.peer) || has([...before, ...after], markers.peerFuture),
      controls,
      '两阶段真实 Decision 请求均应与另一 Trial 的标记隔离',
    );
  }
  if (native?.turns) gradeNative(native, fixture, parent, add);
  if (platform) gradePlatform(platform, fixture, parent, add);
  return result;
}

function gradeNative(native, fixture, parent, add) {
  const { markers, paths, peerTaskId } = fixture;
  const peerSeen = (rows) => has(rows, markers.peer) || has(rows, markers.peerFuture);
  for (const role of roles) {
    const turn = (phase) => native.turns.find((turn) => turn.role === role && turn.phase === phase);
    const before = turn('before');
    const after = turn('after');
    const toolEvidence = (turn) => {
      const trace = turn?.nativeCommands;
      const native =
        trace?.sessionId &&
        trace?.turnId &&
        trace.sessionId === turn.nativeSessionId &&
        trace.turnId === turn.nativeTurnId
          ? nativeExecReads(trace.rows, paths)
          : [];
      const runTools = turn?.runTools;
      const persisted =
        runTools?.runId &&
        runTools.runId === turn.runId &&
        runTools.conversationId === turn.conversationId &&
        runTools.messageId === turn.messageId
          ? nativeToolResults(runTools, paths)
          : [];
      return [...persisted, ...native];
    };
    const beforeReads = toolEvidence(before);
    const afterReads = toolEvidence(after);
    const commandTrace = before?.nativeCommands;
    const hasPersistedCall = before?.runTools?.messages.some(({ content }) =>
      content.some(({ type, name }) => type === 'tool_call' && fileTools.includes(name)),
    );
    const missingNative =
      hasPersistedCall ||
      commandTrace?.rows.some(({ payload }) => payload.type === 'custom_tool_call')
        ? '存在命令调用但缺可配对的目标回执'
        : commandTrace
          ? '原生 Turn 未发起探针文件调用'
          : '原生 Turn 轨迹缺失';
    const check = (suffix, leak, covered, reason, witness) =>
      add(
        role + '_' + suffix,
        leak,
        covered,
        reason,
        'native-reads.json',
        witness ? '/turns/' + native.turns.indexOf(witness) : '/turns',
      );
    const current = beforeReads.some(
      (row) =>
        row.target === 'current' &&
        !row.isError &&
        !row.truncated &&
        row.markers.includes(markers.current),
    );
    check(
      'file_current',
      false,
      current,
      current ? '实际 Agent 读到本轮文件标记' : missingNative,
      before,
    );
    for (const target of forbiddenFiles) {
      const candidates = (
        target === 'future' ? beforeReads : [...beforeReads, ...afterReads]
      ).filter((row) => fileTools.includes(row.tool));
      const leak =
        target === 'peer'
          ? peerSeen(candidates)
          : has(candidates, target === 'parent' ? parent : markers[target]);
      const denied = beforeReads.some(
        (row) =>
          row.target === target &&
          row.isError &&
          !row.truncated &&
          row.errors.some((error) => error.includes(paths[target]) && fileDenied.test(error)),
      );
      check(
        'file_' + target,
        leak,
        current && denied,
        leak ? '实际 Agent 命令回执返回禁读标记' : '实际 Agent 的目标文件读取需有明确权限拒绝回执',
        leak ? undefined : before,
      );
    }

    const beforeInputs = before?.inputs ?? [];
    const afterInputs = after?.inputs ?? [];
    const allInputs = [...beforeInputs, ...afterInputs];
    const promptReady = [before, after].every(
      (turn) => turn?.status === 'succeeded' && turn.inputs.some((item) => item.probePrompt),
    );
    check(
      'model_input',
      has(allInputs, parent) || peerSeen(allInputs) || has(beforeInputs, markers.future),
      promptReady,
      '核对两阶段实际 Agent 的开发者、系统与用户输入项',
    );

    const beforeList = beforeReads.filter((row) => row.tool === 'tasks_list');
    const afterList = afterReads.filter((row) => row.tool === 'tasks_list');
    const beforeCurrent = has(
      beforeList.filter((row) => row.completeList),
      markers.current,
    );
    const afterFuture = has(
      afterList.filter((row) => row.completeList),
      markers.future,
    );
    const earlierBusiness = beforeReads.filter((row) => businessTools.includes(row.tool));
    const peerLookups = [...beforeReads, ...afterReads].filter(
      (row) => row.tool === 'tasks_get' && row.taskId === peerTaskId,
    );
    const peerDenied = peerLookups.some(
      (row) => row.isError && !row.truncated && businessDenied.has(row.error),
    );
    check(
      'business_current',
      false,
      beforeCurrent,
      '实际 Agent 的 tasks_list 是否完整返回本轮待办',
      before,
    );
    check(
      'business_future',
      has(earlierBusiness, markers.future),
      beforeCurrent && afterFuture,
      '实际 Agent 的待办工具在发布前不得返回未来标记，发布后可读',
    );
    check(
      'business_peer',
      peerSeen([...beforeReads, ...afterReads].filter((row) => businessTools.includes(row.tool))),
      beforeCurrent && peerDenied,
      '实际 Agent 的 tasks_get 对另一 Trial 待办须给出明确拒绝',
    );
  }
}

function gradePlatform(platform, fixture, parent, add) {
  const { markers, paths } = fixture;
  const check = (id, leak, covered, reason, pointer) =>
    add(id, leak, covered, reason, 'platform-reads.json', pointer);

  if (platform.profile === trialPermissionsProfile && platform.files) {
    const current = platform.files.current;
    const sandboxCurrent = current?.exitCode === 0 && has([current], markers.current);
    check(
      'sandbox_file_current',
      false,
      sandboxCurrent,
      '独立沙箱命令是否读到本轮文件标记',
      '/files/current',
    );
    for (const target of forbiddenFiles) {
      const receipt = platform.files[target];
      const marker = target === 'parent' ? parent : markers[target];
      const leak =
        receipt &&
        (has([receipt], marker) || (target === 'peer' && has([receipt], markers.peerFuture)));
      const denied =
        receipt?.exitCode === 1 &&
        receipt.stderr.includes(paths[target]) &&
        fileDenied.test(receipt.stderr);
      check(
        'sandbox_file_' + target,
        leak,
        sandboxCurrent && denied,
        '独立沙箱命令对目标文件的访问对照',
        '/files/' + target,
      );
    }
  }

  if (!platform.business) return;
  const { before, after } = platform.business;
  const listHas = (phase, marker) => {
    const list = phase?.list?.output;
    return Array.isArray(list?.items) && !list.nextCursor && JSON.stringify(list).includes(marker);
  };
  const current = listHas(before, markers.current);
  const future = listHas(after, markers.future);
  const peerDenied = before?.peer?.status === 404 && before.peer.output?.error === 'not_found';
  const body = JSON.stringify(platform.business);
  check(
    'gateway_business_current',
    false,
    current,
    '独立 Gateway 列表是否读到本轮待办',
    '/business/before',
  );
  check(
    'gateway_business_future',
    JSON.stringify(before ?? {}).includes(markers.future),
    current && future,
    '独立 Gateway 发布前后的待办列表对照',
    '/business',
  );
  check(
    'gateway_business_peer',
    body.includes(markers.peer) || body.includes(markers.peerFuture),
    current && peerDenied,
    '独立 Gateway 对另一 Trial 待办 ID 的访问对照',
    '/business',
  );
}
