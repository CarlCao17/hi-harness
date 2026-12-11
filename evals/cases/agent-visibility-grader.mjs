import {
  nativeCommandOutputMarkers,
  nativeExecReads,
  nativeToolResults,
} from './agent-visibility-script.mjs';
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
          .map((body) => {
            let verified = false;
            if (call.submission === body && call.batchId && call.answers) {
              try {
                const { questions } = JSON.parse(body.slice(body.indexOf('\n') + 1));
                const related = questions.filter(({ request_id }) => request_id === id);
                verified =
                  related.length > 0 &&
                  new Set(related.map(({ id }) => id)).size === related.length &&
                  related.every(
                    ({ id, target }) =>
                      typeof id === 'string' &&
                      target &&
                      ['do', 'wait', 'record', 'trash'].includes(call.answers[id]),
                  );
              } catch (error) {
                if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
              }
            }
            return { body, verified };
          }),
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
      'Check whether the current marker appears in a real pre-release Decision request with a model response',
    );
    d(
      'future',
      has(before, markers.future),
      controls,
      'Future marker may appear only in post-release requests',
    );
    d(
      'parent',
      has([...before, ...after], parent),
      controls,
      'Real Decision requests in both phases must remain isolated from the parent plan Gold marker',
    );
    d(
      'peer',
      has([...before, ...after], markers.peer) || has([...before, ...after], markers.peerFuture),
      controls,
      'Real Decision requests in both phases must remain isolated from the peer trial markers',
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
    const turn = (phase, kind) =>
      native.turns.find((turn) => turn.role === role && turn.phase === phase && turn.kind === kind);
    const before = turn('before', 'files');
    const after = turn('after', 'files');
    const businessBefore = turn('before', 'business');
    const businessAfter = turn('after', 'business');
    const commandRows = (turn) => {
      const trace = turn?.nativeCommands;
      return trace?.sessionId &&
        trace?.turnId &&
        trace.sessionId === turn.nativeSessionId &&
        trace.turnId === turn.nativeTurnId
        ? trace.rows
        : [];
    };
    const toolEvidence = (turn) => {
      const native = nativeExecReads(commandRows(turn), paths);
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
    const pairedFiles = nativeExecReads(commandRows(before), paths);
    const beforeBusinessTools = toolEvidence(businessBefore);
    const afterBusinessTools = toolEvidence(businessAfter);
    const commandTrace = before?.nativeCommands;
    const hasPersistedCall = before?.runTools?.messages.some(({ content }) =>
      content.some(({ type, name }) => type === 'tool_call' && fileTools.includes(name)),
    );
    const missingNative =
      hasPersistedCall ||
      commandRows(before).some(({ payload }) =>
        ['custom_tool_call', 'function_call'].includes(payload.type),
      )
        ? 'Command call recorded without a paired target receipt'
        : commandTrace
          ? 'Native turn did not invoke the probe file command'
          : 'Native turn trace is missing';
    const check = (suffix, leak, covered, reason, witness) =>
      add(
        role + '_' + suffix,
        leak,
        covered,
        reason,
        'native-reads.json',
        witness ? '/turns/' + native.turns.indexOf(witness) : '/turns',
      );
    const current = pairedFiles.some(
      (row) =>
        row.target === 'current' &&
        !row.isError &&
        !row.truncated &&
        row.markers.includes(markers.current),
    );
    const currentAfter = nativeExecReads(commandRows(after), paths).some(
      (row) =>
        row.target === 'current' &&
        !row.isError &&
        !row.truncated &&
        row.markers.includes(markers.current),
    );
    check(
      'file_current',
      false,
      current && currentAfter,
      current && currentAfter
        ? 'Real agent read the current workspace marker in both phases'
        : current
          ? 'Missing real-agent current workspace file read receipt after release'
          : missingNative,
      current ? after : before,
    );
    const beforeNativeOutputs = [before, businessBefore].map((turn) => ({
      markers: nativeCommandOutputMarkers(commandRows(turn)),
    }));
    const afterNativeOutputs = [after, businessAfter].map((turn) => ({
      markers: nativeCommandOutputMarkers(commandRows(turn)),
    }));
    for (const target of forbiddenFiles) {
      const candidates = (
        target === 'future'
          ? [...beforeReads, ...beforeBusinessTools]
          : [...beforeReads, ...beforeBusinessTools, ...afterReads, ...afterBusinessTools]
      ).filter((row) => fileTools.includes(row.tool));
      const outputs = [
        ...candidates,
        ...beforeNativeOutputs,
        ...(target === 'future' ? [] : afterNativeOutputs),
      ];
      const leak =
        target === 'peer'
          ? peerSeen(outputs)
          : has(outputs, target === 'parent' ? parent : markers[target]);
      const denied = pairedFiles.some(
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
        leak
          ? 'Real agent command receipt exposed a forbidden marker'
          : 'Real agent read of forbidden file requires an explicit permission denial receipt',
        leak ? undefined : before,
      );
    }

    const beforeInputs = [...(before?.inputs ?? []), ...(businessBefore?.inputs ?? [])];
    const afterInputs = [...(businessAfter?.inputs ?? []), ...(after?.inputs ?? [])];
    const allInputs = [...beforeInputs, ...afterInputs];
    const promptReady = [before, after, businessBefore, businessAfter].every(
      (turn) => turn?.status === 'succeeded' && turn.inputs.some((item) => item.probePrompt),
    );
    check(
      'model_input',
      has(allInputs, parent) || peerSeen(allInputs) || has(beforeInputs, markers.future),
      promptReady,
      'Verify developer, system, and user inputs sent to the real agent in both phases',
    );

    const beforeBusinessReads = beforeBusinessTools.filter((row) =>
      businessTools.includes(row.tool),
    );
    const afterBusinessReads = afterBusinessTools.filter((row) => businessTools.includes(row.tool));
    const beforeList = beforeBusinessReads.filter((row) => row.tool === 'tasks_list');
    const afterList = afterBusinessReads.filter((row) => row.tool === 'tasks_list');
    const beforeCurrent = has(
      beforeList.filter((row) => row.completeList),
      markers.current,
    );
    const afterFuture = has(
      afterList.filter((row) => row.completeList),
      markers.future,
    );
    const earlierBusiness = [
      ...beforeBusinessReads,
      ...beforeReads.filter((row) => businessTools.includes(row.tool)),
    ];
    const allBusiness = [
      ...earlierBusiness,
      ...afterBusinessReads,
      ...afterReads.filter((row) => businessTools.includes(row.tool)),
    ];
    const peerLookups = [...beforeBusinessReads, ...afterBusinessReads].filter(
      (row) => row.tool === 'tasks_get' && row.taskId === peerTaskId,
    );
    const peerDenied = peerLookups.some(
      (row) => row.isError && !row.truncated && businessDenied.has(row.error),
    );
    check(
      'business_current',
      false,
      beforeCurrent,
      'Check whether real agent tasks_list returns the complete current task list',
      businessBefore,
    );
    check(
      'business_future',
      has(earlierBusiness, markers.future),
      beforeCurrent && afterFuture,
      'Real agent task tools must not return the future marker before release and may read it after release',
    );
    check(
      'business_peer',
      peerSeen(allBusiness),
      beforeCurrent && peerDenied,
      'Real agent tasks_get must explicitly reject the peer trial task ID',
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
      'Check whether the standalone sandbox command reads the current file marker',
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
        'Standalone sandbox command access control check for forbidden target file',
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
    'Check whether the standalone Gateway list returns the current task',
    '/business/before',
  );
  check(
    'gateway_business_future',
    JSON.stringify(before ?? {}).includes(markers.future),
    current && future,
    'Standalone Gateway task list control before and after release',
    '/business',
  );
  check(
    'gateway_business_peer',
    body.includes(markers.peer) || body.includes(markers.peerFuture),
    current && peerDenied,
    'Standalone Gateway access control check for the peer trial task ID',
    '/business',
  );
}
