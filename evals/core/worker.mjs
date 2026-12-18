import { diagnostic } from './diagnostics.mjs';
import { pathToFileURL } from 'node:url';
import { fieldsOf, limit, validKind } from '../trajectories/schema.mjs';
import { digest, moduleRef } from './files.mjs';

async function load(group, name, hash) {
  const { path } = await moduleRef(group, name, hash);
  return import(pathToFileURL(path).href);
}

async function run(job, signal) {
  const result = { status: 'unknown' };
  let phase = 'setup';
  const started = performance.now();
  let handle,
    checkpoint = 0,
    emitted = 0;
  function send(channel, kind, fields = {}) {
    if (!process.connected) return false;
    if (!validKind(kind) || !fields || typeof fields !== 'object') {
      process.send({ phase: 'trace', channel: 'engineering', kind: 'trace.invalid' });
      return false;
    }
    process.send({ phase: 'trace', channel, kind, fields: fieldsOf(fields) });
    return true;
  }
  const engineering = (kind, fields) => send('engineering', kind, fields);
  function trace(kind, fields) {
    if (emitted < limit) {
      if (send('agent', kind, fields)) emitted++;
    } else if (emitted === limit) {
      emitted++;
      engineering('trace.truncated', { count: limit });
    }
  }
  engineering('setup.started');
  try {
    const { open } = await load('environments', job.environment.builder, job.environmentHash);
    const { execute } = await load('adapters', job.adapter, job.adapterHash);
    handle = await open(job.environment, {
      directory: process.cwd(),
      signal,
      trialId: job.trialId,
      engineering,
    });
    result.setupMs = performance.now() - started;
    engineering('setup.finished', {
      setupMs: result.setupMs,
      status: handle.unsupported ? 'unsupported' : 'ready',
    });
    if (handle.unsupported)
      return Object.assign(result, { status: 'not_executed', reason: handle.unsupported });
    phase = 'execute';
    engineering('execution.started');
    process.send({ phase });
    const begin = performance.now();
    try {
      signal.throwIfAborted();
      const capture = (observation) => {
        engineering('observation.captured', {
          checkpoint: ++checkpoint,
          digest: digest(JSON.stringify(observation)),
        });
        result.observation = observation;
        if (process.connected) process.send({ phase: 'progress', result });
      };
      const { observation, usage } = await execute(handle, job.input, {
        signal,
        window: job.window,
        capture,
        trace,
      });
      if (emitted === 0) throw Error('Observed execution emitted zero agent trace events');
      result.observation = observation;
      result.usage = usage;
      result.status = 'observed';
      engineering('observation.final', {
        complete: observation.complete,
        digest: digest(JSON.stringify(observation)),
      });
    } finally {
      result.elapsedMs = performance.now() - begin;
    }
  } catch (error) {
    result.reason = signal.aborted ? 'cancelled' : phase + '_failed';
    if (error?.code === 'ERR_MODULE_NOT_FOUND') result.reason = 'build_unavailable';
    const details = diagnostic(error);
    if (details.httpStatus) result.httpStatus = details.httpStatus;
    if (!signal.aborted) result.diagnostics = [{ phase, ...details }];
    engineering(phase === 'execute' ? 'execution.failed' : 'setup.failed', {
      reason: result.reason,
      ...details,
    });
  } finally {
    if (phase === 'execute')
      engineering('execution.finished', { status: result.status, elapsedMs: result.elapsedMs });
    engineering('cleanup.started');
    if (process.connected) process.send({ phase: 'cleanup', result });
    try {
      await handle?.close?.();
      engineering('cleanup.finished', { status: 'ok' });
    } catch (error) {
      const details = diagnostic(error);
      result.status = 'unknown';
      result.reason ??= 'cleanup_failed';
      result.diagnostics = [...(result.diagnostics ?? []), { phase: 'cleanup', ...details }];
      engineering('cleanup.failed', details);
    }
  }
  return result;
}

const controller = new AbortController();
process.on('disconnect', () => controller.abort());
process.once('message', async (job) => {
  process.once('message', () => controller.abort());
  const result = await run(job, controller.signal);
  if (process.connected) process.send({ phase: 'done', result }, () => process.exit(0));
});
