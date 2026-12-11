import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export function processIdentity(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1, 'Invalid process ID');
  let result;
  try {
    result = execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'pgid=,lstart=,command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (error) {
    if (error.status === 1 && !error.stdout) return null;
    throw error;
  }
  if (!result) return null;
  const row = result.match(/^(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.*)$/);
  assert.ok(row, 'Cannot read a verifiable process identity');
  return { pid, group: Number(row[1]), started: row[2], command: row[3] };
}

export function groupExists(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

// Live parent knows the group it spawned. Recovery must first prove that identity.
export async function reclaim(pid) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    if (!groupExists(pid)) return true;
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    for (let i = 0; i < 20 && groupExists(pid); i++) await delay(50);
  }
  return !groupExists(pid);
}

export async function recoverOwnedGroup(owned, token) {
  assert.equal(owned.pid, owned.group, 'Trial does not own its group');
  assert.ok(owned.command.endsWith(' ' + token), 'Trial group lacks the recorded ownership token');
  if (!groupExists(owned.pid)) return true;
  const actual = processIdentity(owned.pid);
  assert.deepEqual(actual, owned, 'Cannot verify the live group leader; no signal was sent');
  return reclaim(owned.pid);
}
