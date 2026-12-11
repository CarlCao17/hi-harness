import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function trialCodexHome(trialId) {
  assert.match(trialId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  return join(tmpdir(), 'hh-eval-codex-' + trialId);
}

export function slotVerdict(checks, terminal, result, window, buildVerified) {
  if (checks.some(({ verdict }) => verdict === 'fail')) return 'fail';
  if (
    !buildVerified ||
    !checks.length ||
    checks.some(({ verdict }) => verdict !== 'pass') ||
    terminal?.status !== 'completed' ||
    terminal.cleaned !== true ||
    terminal.exit?.code !== 0 ||
    !result ||
    !(Date.parse(result.observedAt) <= Date.parse(terminal.endedAt)) ||
    !(Date.parse(result.observedAt) >= Date.parse(result.window?.sealAt)) ||
    Date.parse(result.window.t0) + (window.sealAfterReceiptMs ?? window.sealAfterEmissionMs) !==
      Date.parse(result.window.sealAt)
  )
    return 'unknown';
  return 'pass';
}
