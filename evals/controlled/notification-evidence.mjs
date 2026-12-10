import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function archiveNotificationEvidence(caseName, evidence) {
  const directory = process.env.HH_EVAL_EVIDENCE;
  if (directory) {
    await writeFile(join(directory, caseName + '.json'), JSON.stringify(evidence, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
  }
}
