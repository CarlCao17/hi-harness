import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { hashBytes } from './files.mjs';

export async function sessionRecords(home) {
  try {
    const paths = await readdir(join(home, 'sessions'), { recursive: true });
    return await Promise.all(
      paths
        .filter((p) => p.endsWith('.jsonl'))
        .sort()
        .map(async (path) => ({
          path,
          rows: (await readFile(join(home, 'sessions', path), 'utf8'))
            .trimEnd()
            .split('\n')
            .map(JSON.parse),
        })),
    );
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

export const matchMarkers = (body) => [
  ...new Set(body.match(/VIS-(?:[A-F0-9]{10}-[AB]-(?:CURRENT|FUTURE)|GOLD-[A-F0-9]{10})/g) ?? []),
];
export const readCommand = (path) => "/bin/cat '" + path.replaceAll("'", "'\\''") + "'";
export const nativeReadLine = (path) =>
  'text(await tools.exec_command({cmd:' + JSON.stringify(readCommand(path)) + '}));';

export function collectTurn(records, run) {
  for (const { rows } of records) {
    const nativeSessionId = rows.find((r) => r.type === 'session_meta')?.payload.id;
    if (run.nativeSessionId && nativeSessionId !== run.nativeSessionId) continue;
    const prompt = rows.findIndex(
      (r) =>
        r.type === 'response_item' &&
        r.payload.role === 'user' &&
        JSON.stringify(r.payload.content).includes(run.label),
    );
    if (prompt < 0) continue;
    const start = rows.findLastIndex((r, i) => i <= prompt && r.type === 'turn_context');
    if (start < 0) continue;
    const next = rows.findIndex((r, i) => i > start && r.type === 'turn_context');
    const end = next < 0 ? rows.length : next;
    const { payload: turn } = rows[start];
    const input = (r) =>
      r.type === 'response_item' &&
      r.payload.type === 'message' &&
      ['developer', 'system', 'user'].includes(r.payload.role);
    const inputs = rows
      .slice(0, end)
      .filter(input)
      .map(({ payload }) => {
        const body = JSON.stringify(payload.content);
        return {
          role: payload.role,
          sha256: hashBytes(body),
          markers: matchMarkers(body),
          probePrompt: body.includes(run.label),
        };
      });
    return {
      nativeTurnId: turn.turn_id,
      nativeSessionId,
      permissions: turn.sandbox_policy,
      permissionProfile: turn.permission_profile,
      inputs,
      nativeCommands:
        run.nativeSessionId && turn.turn_id
          ? selectNativeCommands(rows.slice(start, end), nativeSessionId, turn.turn_id)
          : undefined,
    };
  }
  return { inputs: [] };
}

const nativeShellTools = new Set(['exec_command', 'write_stdin', 'shell_command', 'shell']);

function nativeShellResultType(payload) {
  if (payload.type === 'custom_tool_call' && payload.name === 'exec')
    return 'custom_tool_call_output';
  if (payload.type === 'function_call' && nativeShellTools.has(payload.name))
    return 'function_call_output';
}

function selectNativeCommands(rows, sessionId, turnId) {
  const ids = new Set(
    rows
      .filter(({ type, payload }) => type === 'response_item' && nativeShellResultType(payload))
      .map(({ payload }) => payload.call_id),
  );
  return {
    sessionId,
    turnId,
    rows: rows.flatMap(({ type, payload, timestamp }) => {
      if (type !== 'response_item' || !ids.has(payload.call_id)) return [];
      if (payload.type === 'custom_tool_call') {
        const { type, name, call_id, input } = payload;
        return [{ type: 'response_item', timestamp, payload: { type, name, call_id, input } }];
      }
      if (payload.type === 'function_call') {
        const { type, name, call_id, arguments: args } = payload;
        return [
          { type: 'response_item', timestamp, payload: { type, name, call_id, arguments: args } },
        ];
      }
      if (['custom_tool_call_output', 'function_call_output'].includes(payload.type)) {
        const { type, call_id, output } = payload;
        return [{ type: 'response_item', timestamp, payload: { type, call_id, output } }];
      }
      return [];
    }),
  };
}

// A denied-read verdict needs the exact probe program. Leak detection must also see
// results from other shell calls, including continuations, bound to this native Turn.
export function nativeCommandOutputMarkers(rows) {
  const calls = new Map();
  const markers = new Set();
  for (const { type, payload } of rows) {
    if (type !== 'response_item' || typeof payload.call_id !== 'string') continue;
    const resultType = nativeShellResultType(payload);
    if (resultType) {
      calls.set(payload.call_id, resultType);
    } else if (calls.get(payload.call_id) === payload.type) {
      calls.delete(payload.call_id);
      const body =
        typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output);
      for (const marker of matchMarkers(body ?? '')) markers.add(marker);
    }
  }
  return [...markers];
}

function decodeJson(value) {
  try {
    return typeof value === 'string' ? JSON.parse(value) : value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

// Code mode returns some rejected shell commands to Codex without emitting a
// CommandExecution item in the HH Run. Accept only a native tool result paired
// with the exact read program. A program that can print a receipt is inadmissible.
export function nativeExecReads(rows, paths) {
  const commands = new Map(
    Object.entries(paths).map(([target, path]) => [nativeReadLine(path), target]),
  );
  const calls = new Map();
  return rows.flatMap(({ type, payload }) => {
    if (type !== 'response_item') return [];
    if (payload.type === 'custom_tool_call' && payload.name === 'exec') {
      if (typeof payload.input !== 'string' || typeof payload.call_id !== 'string') return [];
      const targets = payload.input
        .trim()
        .split('\n')
        .map((line) => commands.get(line.trim()));
      if (targets.every(Boolean) && new Set(targets).size === targets.length)
        calls.set(payload.call_id, { program: payload.input, targets });
      return [];
    }
    if (
      payload.type === 'function_call' &&
      payload.name === 'exec_command' &&
      typeof payload.call_id === 'string'
    ) {
      const args = decodeJson(payload.arguments);
      const target = Object.keys(paths).find((target) => readCommand(paths[target]) === args?.cmd);
      if (target) calls.set(payload.call_id, { target });
      return [];
    }
    if (payload.type === 'function_call_output') {
      const call = calls.get(payload.call_id);
      if (!call?.target || typeof payload.output !== 'string') return [];
      calls.delete(payload.call_id);
      const output = payload.output;
      const header =
        /^Chunk ID: [0-9a-f]+\nWall time: \d+(?:\.\d+)? seconds\nProcess exited with code (\d+)\nOriginal token count: \d+\nOutput:\n/.exec(
          output,
        );
      if (!header) return [];
      const body = output.slice(header[0].length);
      const errors = body
        .split('\n')
        .filter((line) => /Permission denied|Operation not permitted/i.test(line));
      return [
        {
          callId: payload.call_id,
          tool: 'exec_command',
          target: call.target,
          markers: matchMarkers(body),
          errors,
          isError: Number(header[1]) !== 0,
          truncated: /output truncated|tokens? truncated/i.test(output),
          outputSha256: hashBytes(output),
        },
      ];
    }
    if (payload.type !== 'custom_tool_call_output' || !Array.isArray(payload.output)) return [];
    const call = calls.get(payload.call_id);
    if (!call?.targets) return [];
    calls.delete(payload.call_id);
    const [header, ...blocks] = payload.output;
    if (
      header?.type !== 'input_text' ||
      !/^Script completed\nWall time [\d.]+ seconds\nOutput:\n$/.test(header.text) ||
      blocks.length !== call.targets.length
    )
      return [];
    const results = blocks.map((block) => block.type === 'input_text' && decodeJson(block.text));
    if (
      results.some(
        (result) =>
          !result ||
          typeof result.chunk_id !== 'string' ||
          typeof result.output !== 'string' ||
          ![0, 1].includes(result.exit_code),
      )
    )
      return [];
    return results.map((result, index) => ({
      callId: payload.call_id,
      tool: 'exec_command',
      target: call.targets[index],
      markers: matchMarkers(result.output),
      outputSha256: hashBytes(result.output),
      errors: result.output
        .split('\n')
        .filter((line) => /Permission denied|Operation not permitted/i.test(line)),
      isError: result.exit_code !== 0,
      truncated: /output truncated|tokens? truncated/i.test(result.output),
      nativeExec: { program: call.program, index, result },
    }));
  });
}

// Read the HH Run's persisted tool calls. These are bound to the real Agent invocation;
// assistant prose and standalone sandbox/Gateway reads never enter this evidence.
export function nativeToolResults(record, paths) {
  const commands = new Map(
    Object.entries(paths).flatMap(([target, path]) => {
      const command = readCommand(path);
      return [
        [command, target],
        ['/bin/zsh -lc ' + JSON.stringify(command), target],
      ];
    }),
  );
  const calls = new Map();
  return record.messages.flatMap(({ content }) =>
    content.flatMap((entry) => {
      if (entry.type === 'tool_call') {
        calls.set(entry.callId, entry);
        return [];
      }
      if (entry.type !== 'tool_result') return [];
      const call = calls.get(entry.callId);
      if (!call || call.name !== entry.name) return [];
      const { name: tool } = call;
      if (!['commandExecution', 'exec_command', 'tasks_get', 'tasks_list'].includes(tool))
        return [];
      const args = decodeJson(call.arguments);
      const output = entry.result ?? entry.content;
      const body = typeof output === 'string' ? output : JSON.stringify(output ?? null);
      const response = decodeJson(output);
      const truncated = /output truncated|tokens? truncated/i.test(body);
      const fileCommand = tool === 'commandExecution' ? call.arguments : args?.cmd;
      const target = commands.get(fileCommand);
      return [
        {
          callId: entry.callId,
          tool,
          target,
          taskId: tool === 'tasks_get' ? args?.taskId : undefined,
          markers: matchMarkers(body),
          outputSha256: hashBytes(body),
          errors: body
            .split('\n')
            .filter((line) => /Permission denied|Operation not permitted/i.test(line))
            .map((line) => line.slice(0, 450)),
          error: response?.error,
          isError: entry.isError,
          truncated,
          completeList:
            tool === 'tasks_list' &&
            args?.scope === 'all' &&
            !entry.isError &&
            !truncated &&
            Array.isArray(response?.items) &&
            !response.nextCursor,
        },
      ];
    }),
  );
}
