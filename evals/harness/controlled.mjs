import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hashBytes, readJson } from './files.mjs';

const exec = promisify(execFile);
const escapePattern = (text) =>
  [...text].map((char) => ('.+*?^$()[]{}|\\'.includes(char) ? '\\' + char : char)).join('');

export const combine = (values) =>
  ['fail', 'unknown', 'not_executed', 'pass'].find((state) => values.includes(state));

export async function freezeControlled(root, definition) {
  assert.ok(Array.isArray(definition.tests));
  if (!definition.tests.length)
    assert.ok(definition.precondition, 'State the missing prerequisite');
  return Promise.all(
    definition.tests.map(async ({ file, name, evidence = [] }) => {
      assert.match(file, /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.mjs$/);
      assert.ok(typeof name === 'string' && name.trim() && !/[\r\n]/.test(name));
      assert.ok(
        Array.isArray(evidence) && evidence.every((part) => /^[A-Za-z0-9_.-]+\.json$/.test(part)),
      );
      const path = join(root, file);
      assert.equal(await realpath(path), path);
      return { file, name, evidence, sha256: hashBytes(await readFile(path)) };
    }),
  );
}

export async function runControlled(root, directory, definition, tests, repeat) {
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
      const file = join(root, test.file);
      assert.equal(hashBytes(await readFile(file)), test.sha256, 'Controlled test changed');
      const pattern = escapePattern(test.name);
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
            env: { ...process.env, HH_EVAL_EVIDENCE: evidenceRoot },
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
      const matches = [
        ...output.stdout.matchAll(new RegExp('^(ok|not ok) \\d+ - ' + pattern + '$', 'gm')),
      ];
      const evidence = [];
      for (const name of test.evidence) {
        const path = join(evidenceRoot, name);
        const value = await readJson(path).catch((error) => {
          if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
          throw error;
        });
        if (value && typeof value === 'object' && Object.keys(value).length)
          evidence.push({ name, sha256: hashBytes(await readFile(path)) });
      }
      const verdict =
        matches.length !== 1 || exit === null
          ? 'unknown'
          : matches[0][1] === 'not ok'
            ? 'fail'
            : exit === 0 && evidence.length === test.evidence.length
              ? 'pass'
              : 'unknown';
      results.push({ name: test.name, verdict, exit, folder, evidence, logSha256: hashBytes(raw) });
    }
    rounds.push({ round, verdict: combine(results.map(({ verdict }) => verdict)), tests: results });
  }
  return { verdict: combine(rounds.map(({ verdict }) => verdict)), rounds };
}
