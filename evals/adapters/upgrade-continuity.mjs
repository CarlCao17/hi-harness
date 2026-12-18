export async function execute(handle, _input, { trace }) {
  trace('upgrade.checked', { stage: 'task', status: 'not_implemented' });
  return {
    observation: {
      before: Boolean(handle.before),
      after: Boolean(handle.after),
      complete: false,
      reason: 'upgrade_runner_requires_release_artifacts',
    },
    usage: { complete: true, operations: [] },
  };
}
