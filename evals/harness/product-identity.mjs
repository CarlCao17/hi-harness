import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, readlink, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

const trackedRoots = ['apps', 'packages', 'plugins', 'distributions', 'scripts', 'tests'];
const ignored = new Set(['.cache', '.git', '.runtime']);

export async function productRevision(root) {
  const source = await readFile(join(root, 'build-source.json'), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (source !== undefined) {
    const { revision, coreRevision, dirty, coreDirty } = JSON.parse(source);
    assert.match(revision, /^[a-f0-9]{40}$/);
    assert.match(coreRevision, /^[a-f0-9]{40}$/);
    assert.equal(dirty, false, 'Employee revision must be clean');
    assert.equal(coreDirty, false, 'Core revision must be clean');
    return { commitSha: revision, coreRevision };
  }
  return {
    commitSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  };
}

export async function productIdentity(checkout) {
  const root = await realpath(checkout);
  const revision = await productRevision(root);
  const sha = createHash('sha256');
  async function add(path, link = false) {
    const name = relative(root, path);
    sha.update(JSON.stringify([name, link ? 'symlink' : 'file']) + '\0');
    if (link) {
      const target = await readlink(path);
      sha.update(target.startsWith(root + '/') ? relative(dirname(path), target) : target);
    } else {
      for await (const chunk of createReadStream(path)) sha.update(chunk);
    }
    sha.update('\0');
  }
  async function walk(path, optional = false, skipPackageStores = false) {
    const entries = await readdir(path, { withFileTypes: true }).catch((error) => {
      if (optional && error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (ignored.has(entry.name) || entry.name.startsWith('.env')) continue;
      if (skipPackageStores && entry.name === '.pnpm') continue;
      const file = join(path, entry.name);
      if (entry.isSymbolicLink()) await add(file, true);
      else if (entry.isFile()) await add(file);
      else if (entry.isDirectory()) await walk(file, false, skipPackageStores);
    }
  }
  for (const path of trackedRoots) await walk(join(root, path), true, true);
  await walk(join(root, 'node_modules'), true);
  for (const path of ['distribution.json', 'package.json', 'pnpm-lock.yaml', 'build-source.json']) {
    await add(join(root, path)).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  return { ...revision, artifactSha256: sha.digest('hex') };
}
