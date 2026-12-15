import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, readdir, realpath, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { freezeControlled } from './controlled.mjs';
import { hashBytes } from './files.mjs';
import { productIdentity } from './product-identity.mjs';
async function verifyProduct(root, build) {
  const identity = await productIdentity(root);
  assert.equal(identity.commitSha, build.commitSha);
  assert.equal(identity.artifactSha256, build.buildSha256);
}

export async function prepareControlled({ root, source, out, controlled, build }) {
  if (controlled.length) {
    assert.equal(
      await realpath(build.productRoot),
      root,
      'Run controlled Cases from their built checkout',
    );
    await verifyProduct(root, build);
  }
  const controlledRoot = join(await realpath(out), 'controlled-inputs');
  if (controlled.some(({ definition }) => definition.tests.length)) {
    const directory = join(controlledRoot, 'evals', 'controlled');
    const originals = join(source, 'controlled');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    for (const name of (await readdir(originals)).sort()) {
      if (/^[A-Za-z0-9_.-]+\.(mjs|json)$/.test(name))
        await copyFile(join(originals, name), join(directory, name));
    }
  }
  const inventory = await readdir(join(controlledRoot, 'evals', 'controlled')).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const controlledSource = Object.fromEntries(
    await Promise.all(
      inventory
        .sort()
        .map(async (name) => [
          name,
          hashBytes(await readFile(join(controlledRoot, 'evals', 'controlled', name))),
        ]),
    ),
  );
  const tests = new Map(
    await Promise.all(
      controlled.map(async (entry) => [
        entry.id,
        await freezeControlled(controlledRoot, entry.definition),
      ]),
    ),
  );

  async function withEnvironment(execute) {
    const links = [];
    try {
      if (inventory.length)
        for (const name of ['apps', 'packages', 'plugins']) {
          const path = join(controlledRoot, name);
          await symlink(join(root, name), path);
          links.push(path);
        }
      await execute(controlledRoot);
    } finally {
      await Promise.all(links.map((path) => rm(path, { force: true })));
    }
    if (controlled.length) await verifyProduct(root, build);
  }
  return { tests, controlledSource, withEnvironment };
}
