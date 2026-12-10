import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

// Windows lacks O_NOFOLLOW. Bind the regular directory entry to the opened file ID.
export async function openRegular(path: string) {
  if (process.platform !== 'win32')
    return open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  const entry = await lstat(path, { bigint: true });
  if (!entry.isFile()) throw new Error('file_not_regular');
  const file = await open(path, 'r');
  try {
    const actual = await file.stat({ bigint: true });
    if (entry.dev !== actual.dev || entry.ino !== actual.ino) throw new Error('file_changed');
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}
