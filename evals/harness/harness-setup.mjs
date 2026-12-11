import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { productIdentity } from './product-identity.mjs';

import { pathToFileURL } from 'node:url';
const runtimeModule = 'apps/runtime-service';
const codexModule = 'packages/harness-driver-codex';
const incompatible =
  'Setup is incompatible with V4: select an HH ref with Codex permissionsProfile support';

// Check the selected ref's schema, forwarding path and native driver together.
function assertPermissionsProfile(runtime, driver) {
  assert.ok(
    /\bpermissionsProfile:\s*z\s*\.\s*string\s*\(/.test(runtime) &&
      /\{\s*permissionsProfile:\s*profile\.permissionsProfile\s*,?\s*\}/.test(runtime) &&
      /\bif\s*\(\s*this\.options\.permissionsProfile\s*\)\s*\{?\s*return\s*\{[^{}]*\bpermissions:\s*this\.options\.permissionsProfile\b/.test(
        driver,
      ),
    incompatible,
  );
}

export async function assertBuiltPermissionsProfile(hh) {
  const [runtime, driver] = await Promise.all([
    readFile(join(hh, runtimeModule, 'dist/bootstrap/runtime.js'), 'utf8'),
    readFile(join(hh, codexModule, 'dist/adapters/codex.js'), 'utf8'),
  ]).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    throw new Error('Setup is incomplete: rebuild the selected HH ref before planning', {
      cause: error,
    });
  });
  assertPermissionsProfile(runtime, driver);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , root, out] = process.argv;
  assert.ok(out, 'Usage: node harness-setup.mjs PRODUCT_CHECKOUT SETUP_DIRECTORY');
  const productRoot = await realpath(root);
  await assertBuiltPermissionsProfile(productRoot);
  const distribution = JSON.parse(await readFile(join(productRoot, 'distribution.json'), 'utf8'));
  assert.equal(distribution.directory, 'distributions/public', 'Expected a public HH distribution');
  const { commitSha, artifactSha256 } = await productIdentity(productRoot);
  await mkdir(out, { mode: 0o700 });
  await writeFile(
    join(out, 'build.json'),
    JSON.stringify(
      {
        productRoot,
        commitSha,
        buildSha256: artifactSha256,
        runtimeMode: 'real-hh',
        decisionProviderId: 'eval-codex-cli',
        decisionModelId: 'gpt-6.2-sol',
        runtimeProfileId: 'codex',
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx' },
  );
}
