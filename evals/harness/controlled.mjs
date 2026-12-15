import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hashBytes } from './files.mjs';
import { publicEvalEnvironment } from './product-runtime.mjs';

import { combine, escapePattern, scoreControlledTest } from './controlled-score.mjs';
const exec = promisify(execFile);

export async function freezeControlled(root, definition) {
  assert.ok(Array.isArray(definition.tests));
  if (!definition.tests.length)
    assert.ok(definition.precondition, 'State the missing prerequisite');
  return Promise.all(
    definition.tests.map(async ({ id, file, name, evidence = [], required, input, expected }) => {
      assert.match(file, /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.mjs$/);
      assert.ok(typeof name === 'string' && name.trim() && !/[\r\n]/.test(name));
      assert.ok(
        Array.isArray(evidence) && evidence.every((part) => /^[A-Za-z0-9_.-]+\.json$/.test(part)),
      );
      const path = join(root, file);
      assert.equal(await realpath(path), path);
      return {
        id,
        file,
        name,
        evidence,
        required,
        input,
        expected,
        sha256: hashBytes(await readFile(path)),
      };
    }),
  );
}

export async function runControlled(root, frozenRoot, directory, definition, tests, repeat) {
  if (!tests.length)
    return { verdict: 'not_executed', reason: definition.precondition, rounds: [] };
  await mkdir(directory, { mode: 0o700 });
  const rounds = [];
  for (let round = 1; round <= repeat; round++) {
    const results = [];
    for (const [index, test] of tests.entries()) {
      const folder = `round-${round}-test-${index + 1}`;
      const evidenceRoot = join(directory, folder);
      await mkdir(evidenceRoot, { mode: 0o700 });
      const file = join(frozenRoot, test.file);
      assert.equal(hashBytes(await readFile(file)), test.sha256, 'Controlled test changed');
      const pattern = escapePattern(test.name);
      const env = { ...publicEvalEnvironment(root), HH_EVAL_EVIDENCE: evidenceRoot };
      if (test.input) {
        env.HH_EVAL_INPUT = join(evidenceRoot, 'input.json');
        await writeFile(
          env.HH_EVAL_INPUT,
          JSON.stringify({
            caseId: definition.id,
            sampleId: test.id,
            name: test.name,
            input: test.input,
          }),
          { mode: 0o600, flag: 'wx' },
        );
      }
      delete env.NODE_TEST_CONTEXT;
      let exit = 0;
      let output;
      try {
        output = await exec(
          process.execPath,
          [
            '--import',
            join(root, 'scripts/dev/distribution.mjs'),
            '--test',
            '--test-reporter=tap',
            '--test-name-pattern=^' + pattern + '$',
            file,
          ],
          {
            cwd: root,
            env,
            timeout: 90000,
            maxBuffer: 8 * 1024 * 1024,
          },
        );
      } catch (error) {
        output = { stdout: error.stdout ?? '', stderr: error.stderr ?? error.message };
        exit = typeof error.code === 'number' ? error.code : null;
      }
      const raw = output.stdout + '\n' + output.stderr;
      await writeFile(join(evidenceRoot, 'test.tap'), raw, { mode: 0o600, flag: 'wx' });
      results.push(await scoreControlledTest(evidenceRoot, definition, test, folder, exit));
    }
    rounds.push({ round, verdict: combine(results.map(({ verdict }) => verdict)), tests: results });
  }
  return { verdict: combine(rounds.map(({ verdict }) => verdict)), rounds };
}
