import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';

export const jsonBytes = (value) => JSON.stringify(value, null, 2) + '\n';
export const hashBytes = (value) => createHash('sha256').update(value).digest('hex');
export const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
export async function optionalJson(file) {
  try {
    return await readJson(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
export async function writeText(file, contents) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  await writeFile(tmp, contents, { flag: 'wx', mode: 0o600 });
  await rename(tmp, file);
}
export function writeJson(file, value) {
  return writeText(file, jsonBytes(value));
}
