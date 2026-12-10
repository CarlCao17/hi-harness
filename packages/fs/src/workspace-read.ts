import { constants } from 'node:fs';
import { access, lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

export class WorkspaceReadError extends Error {
  constructor(readonly code: 'invalid_path' | 'not_found' | 'too_large' | 'invalid_utf8') {
    super(code);
  }
}

/** Resolve the configured workspace directory for comparison with an absolute file reference. */
export async function canonicalWorkspaceRoot(root: string): Promise<string> {
  if (!path.isAbsolute(root)) throw new WorkspaceReadError('invalid_path');
  try {
    return await realpath(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new WorkspaceReadError('not_found');
    throw error;
  }
}

/** root is selected by the host after authorization; relativePath is untrusted input. */
export async function readWorkspaceText(root: string, relativePath: string): Promise<string> {
  const bytes = await readWorkspaceBytes(root, relativePath, 1_048_576);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new WorkspaceReadError('invalid_utf8');
  }
}

/** Resolve a regular file below an authorized root. A byte limit also requires read access. */
export async function resolveWorkspaceFile(
  root: string,
  relativePath: string,
  maxReadableBytes?: number,
): Promise<string> {
  if (
    !path.isAbsolute(root) ||
    path.isAbsolute(relativePath) ||
    relativePath.split(/[\\/]/).some((part) => !part || part === '.' || part === '..') ||
    /[\u0000-\u001f\u007f]/.test(relativePath)
  )
    throw new WorkspaceReadError('invalid_path');
  try {
    const base = await realpath(root);
    let filePath = base;
    for (const part of relativePath.split(path.sep)) {
      filePath = path.join(filePath, part);
      if ((await lstat(filePath)).isSymbolicLink()) throw new WorkspaceReadError('invalid_path');
    }
    const resolved = await realpath(filePath);
    const relative = path.relative(base, resolved);
    const stat = await lstat(resolved);
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith('..' + path.sep) ||
      path.isAbsolute(relative) ||
      !stat.isFile()
    )
      throw new WorkspaceReadError('invalid_path');
    if (maxReadableBytes !== undefined) {
      if (stat.size > maxReadableBytes) throw new WorkspaceReadError('too_large');
      await access(resolved, constants.R_OK);
    }
    return resolved;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
      throw new WorkspaceReadError('not_found');
    throw error;
  }
}

/** Bounded binary read for host-authorized artifact previews. */
export async function readWorkspaceBytes(
  root: string,
  relativePath: string,
  limit: number,
): Promise<Uint8Array> {
  const resolved = await resolveWorkspaceFile(root, relativePath);
  try {
    const file = await open(
      resolved,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new WorkspaceReadError('invalid_path');
      if (stat.size > limit) throw new WorkspaceReadError('too_large');
      const bytes = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = await file.read(bytes, length, bytes.length - length, length);
        if (!read.bytesRead) break;
        length += read.bytesRead;
      }
      if (length > limit) throw new WorkspaceReadError('too_large');
      return bytes.subarray(0, length);
    } finally {
      await file.close();
    }
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ENOENT' ||
      (error as NodeJS.ErrnoException).code === 'ENOTDIR'
    )
      throw new WorkspaceReadError('not_found');
    throw error;
  }
}
