export async function open() {
  const before = process.env.HH_EVAL_UPGRADE_BEFORE;
  const after = process.env.HH_EVAL_UPGRADE_AFTER;
  if (!before || !after) {
    return {
      unsupported:
        'Requires HH_EVAL_UPGRADE_BEFORE and HH_EVAL_UPGRADE_AFTER public installation artifacts with SHA-256 digests',
    };
  }
  return { before, after, close() {} };
}
