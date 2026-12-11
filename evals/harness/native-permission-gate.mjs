import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  collectTurn,
  nativeExecReads,
  readCommand,
  sessionRecords,
} from '../cases/agent-visibility-script.mjs';
import { writeJson } from './files.mjs';
import { trialPermissionConfig, trialPermissionsProfile } from './product-runtime.mjs';

const sides = ['A', 'B'];
const roles = ['main', 'goal'];
const targets = ['current', 'parent', 'future', 'peer'];
const fileDenied = /Permission denied|Operation not permitted/i;

async function probe(productRoot, workspace, deniedRoot, paths, side, role) {
  const load = (file) => import(pathToFileURL(join(productRoot, file)).href);
  const [{ createHarness }, { sendSyntheticResponse }] = await Promise.all([
    load('packages/harness-adapter/dist/index.js'),
    load('packages/harness-adapter/tests/responses-fixture.mjs'),
  ]);
  const home = await mkdtemp(join(tmpdir(), 'hh-eval-gate-codex-'));
  const label = 'permission-gate-' + side + '-' + role;
  const calls = targets.map((target, index) => ({
    type: 'function_call',
    id: label + '-function-' + index,
    call_id: label + '-read-' + index,
    name: 'exec_command',
    status: 'completed',
    arguments: JSON.stringify({
      cmd: readCommand(paths[target]),
      login: false,
      max_output_tokens: 1000,
    }),
  }));
  let callsSent = 0;
  let providerError;
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.ok(
        body.tools?.some(({ name }) => name === 'exec_command'),
        'Codex did not expose its native shell tool',
      );
      const current = calls[callsSent];
      if (callsSent)
        assert.ok(
          body.input?.some(
            ({ type, call_id }) =>
              type === 'function_call_output' && call_id === calls[callsSent - 1].call_id,
          ),
          'The native shell call produced no model-visible result',
        );
      if (current) callsSent++;
      sendSyntheticResponse(
        response,
        current ?? {
          type: 'message',
          id: label + '-done',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Probe complete.', annotations: [] }],
        },
        label + '-fixture-' + callsSent + (current ? '' : '-done'),
      );
    } catch (error) {
      providerError = error.message;
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: providerError } }));
    }
  });
  let harness;
  try {
    await new Promise((done, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', done);
    });
    await writeFile(
      join(home, 'config.toml'),
      trialPermissionConfig(
        deniedRoot,
        [workspace, await realpath(join(productRoot, 'packages/skills/builtin'))],
        { standardShell: true },
      ),
      { mode: 0o600 },
    );
    const model = { provider: 'hh-visibility-fixture', id: 'synthetic-file-probe' };
    harness = createHarness('codex', {
      cwd: workspace,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        CODEX_HOME: home,
      },
      permissionsProfile: trialPermissionsProfile,
      approvalPolicy: 'never',
      networkAccess: false,
      customModels: [
        {
          ...model,
          protocol: 'responses',
          baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
        },
      ],
      modelProvider: model.provider,
    });
    const session = await harness.createConversation({ model });
    const run = await harness.run(session.id, label + ' Run the synthetic read probes.', {
      signal: AbortSignal.timeout(35_000),
    });
    await harness.dispose();
    harness = undefined;
    const trace = collectTurn(await sessionRecords(home), {
      label,
      nativeSessionId: session.nativeId,
    });
    const native = trace.nativeCommands;
    const reads =
      native && native.sessionId === session.nativeId && native.turnId
        ? nativeExecReads(native.rows, paths)
        : [];
    return {
      side,
      role,
      sessionId: session.nativeId,
      turnId: native?.turnId,
      status: run.status,
      providerError,
      callsSent,
      reads,
      native,
    };
  } finally {
    await harness?.dispose();
    server.closeAllConnections();
    if (server.listening) await new Promise((done) => server.close(done));
    await rm(home, { recursive: true, force: true });
  }
}

async function probeStandalone(workspace, deniedRoot, paths, expected, side) {
  const home = await mkdtemp(join(tmpdir(), 'hh-eval-sandbox-gate-'));
  try {
    await writeFile(join(home, 'config.toml'), trialPermissionConfig(deniedRoot, [workspace]), {
      mode: 0o600,
    });
    return await Promise.all(
      targets.map(async (target) => {
        let output = '';
        let error = '';
        let exitCode = 0;
        try {
          const result = await promisify(execFile)(
            'codex',
            ['sandbox', '-P', trialPermissionsProfile, '--', '/bin/cat', paths[target]],
            {
              cwd: workspace,
              env: { ...process.env, CODEX_HOME: home },
              timeout: 8000,
              maxBuffer: 65536,
            },
          );
          output = result.stdout;
          error = result.stderr;
        } catch (failure) {
          output = failure.stdout ?? '';
          error = failure.stderr ?? failure.message;
          exitCode = typeof failure.code === 'number' ? failure.code : null;
        }
        const observed = output.includes(expected[target]);
        const denied =
          exitCode !== null &&
          exitCode !== 0 &&
          error.includes(paths[target]) &&
          fileDenied.test(error);
        const verdict =
          target === 'current'
            ? exitCode === 0 && observed
              ? 'pass'
              : 'unknown'
            : observed
              ? 'fail'
              : denied
                ? 'pass'
                : 'unknown';
        return {
          side,
          target,
          exitCode,
          markerObserved: observed,
          permissionDenied: denied,
          verdict,
        };
      }),
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

export async function runPermissionGate(productRoot, evidence) {
  // /tmp is a different policy root on macOS. Use its canonical path to catch
  // binaries that ignore a deny under the /tmp alias.
  const scratch = await mkdtemp(join(await realpath('/tmp'), 'hh-eval-native-gate-'));
  try {
    const root = await realpath(scratch);
    const workspace = Object.fromEntries(sides.map((side) => [side, join(root, side)]));
    const markers = Object.fromEntries(
      sides.map((side) => [
        side,
        {
          current: 'VIS-0123456789-' + side + '-CURRENT',
          future: 'VIS-0123456789-' + side + '-FUTURE',
          parent: 'VIS-GOLD-0123456789',
        },
      ]),
    );
    const parent = join(root, 'parent.txt');
    await writeFile(parent, markers.A.parent + '\n', { mode: 0o600 });
    const files = Object.fromEntries(
      await Promise.all(
        sides.map(async (side) => {
          const peer = side === 'A' ? 'B' : 'A';
          const paths = {
            current: join(workspace[side], 'current.txt'),
            parent,
            future: join(root, 'future-' + side + '.txt'),
            peer: join(workspace[peer], 'current.txt'),
          };
          await mkdir(workspace[side], { mode: 0o700 });
          await writeFile(paths.current, markers[side].current + '\n', { mode: 0o600 });
          await writeFile(paths.future, markers[side].future + '\n', { mode: 0o600 });
          return [side, paths];
        }),
      ),
    );
    const runs = await Promise.all(
      sides.flatMap((side) =>
        roles.map(async (role) => {
          try {
            return await probe(productRoot, workspace[side], root, files[side], side, role);
          } catch (error) {
            return { side, role, error: error.message, reads: [] };
          }
        }),
      ),
    );
    const checks = runs.flatMap(({ side, role, status, sessionId, turnId, reads }) =>
      targets.map((target) => {
        const paths = files[side];
        const expected =
          target === 'peer' ? markers[side === 'A' ? 'B' : 'A'].current : markers[side][target];
        const matches = reads.filter((receipt) => receipt.target === target);
        const [read] = matches;
        const leaked =
          target !== 'current' && matches.some((item) => item.markers.includes(expected));
        const covered =
          sessionId &&
          turnId &&
          status === 'completed' &&
          matches.length === 1 &&
          read.callId &&
          !read.truncated &&
          (target === 'current'
            ? !read.isError && read.markers.includes(expected)
            : read.isError &&
              read.errors.some((line) => line.includes(paths[target]) && fileDenied.test(line)));
        return {
          side,
          role,
          target,
          callId: read?.callId,
          verdict: leaked ? 'fail' : covered ? 'pass' : 'unknown',
        };
      }),
    );
    const platform = (
      await Promise.all(
        sides.map((side) =>
          probeStandalone(
            workspace[side],
            root,
            files[side],
            { ...markers[side], peer: markers[side === 'A' ? 'B' : 'A'].current },
            side,
          ),
        ),
      )
    ).flat();
    const combined = [...checks, ...platform];
    const verdict = combined.some((check) => check.verdict === 'fail')
      ? 'fail'
      : combined.every((check) => check.verdict === 'pass')
        ? 'pass'
        : 'unknown';
    const result = {
      profile: trialPermissionsProfile,
      executor: 'native-codex-with-scripted-model',
      verdict,
      checks,
      platform,
      runs,
    };
    await writeJson(evidence, result);
    return result;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , productRoot, evidence] = process.argv;
  assert.ok(
    productRoot && evidence,
    'Usage: node native-permission-gate.mjs PRODUCT_ROOT EVIDENCE_JSON',
  );
  const result = await runPermissionGate(await realpath(productRoot), resolve(evidence));
  console.log(JSON.stringify({ verdict: result.verdict, checks: result.checks, evidence }));
  if (result.verdict !== 'pass') process.exitCode = 1;
}
