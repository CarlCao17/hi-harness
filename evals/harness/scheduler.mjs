import assert from 'node:assert/strict';

// A false result stops new admissions. Already admitted jobs always settle.
export async function schedule(jobs, { parallel, execute, onError }) {
  assert.ok(Number.isSafeInteger(parallel) && parallel > 0, 'Invalid parallelism');
  let next = 0;
  let halted = false;
  async function worker() {
    while (!halted && next < jobs.length) {
      const job = jobs[next++];
      try {
        if ((await execute(job)) === false) halted = true;
      } catch (error) {
        halted = true;
        if (!onError) throw error;
        await onError(job, error);
      }
    }
  }
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(jobs.length, parallel) }, worker),
  );
  const failure = results.find((r) => r.status === 'rejected');
  if (failure) throw failure.reason;
}
