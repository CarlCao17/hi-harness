import { homedir } from 'node:os';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { digest } from '../core/files.mjs';

const validModel = (m) => typeof m === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(m);

async function optionalDigest(file) {
  try {
    return digest(await readFile(file));
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return null;
    throw error;
  }
}

// Keep credentials and local paths outside both plans. Each worker receives only
// the settings needed to acquire its own resources.
export async function configure(selected) {
  const metadata = {};
  const builders = new Set(selected.map((c) => c.environment.builder));

  if (process.env.HH_EVAL_RUNTIME_CONFIG && (builders.has('main') || builders.has('codex-agent'))) {
    metadata.profile = process.env.HH_EVAL_PROFILE;
    metadata.runtimeConfigHash = digest(
      await readFile(resolve(process.env.HH_EVAL_RUNTIME_CONFIG)),
    );
  }

  const decisionConfig = process.env.HH_EVAL_DECISION_CONFIG;
  if (builders.has('decision') || builders.has('codex-agent')) {
    if (decisionConfig)
      metadata.decisionConfigHash = digest(await readFile(resolve(decisionConfig)));
    else if (process.env.HH_EVAL_JEV_URL)
      metadata.decisionEndpointHash = digest(process.env.HH_EVAL_JEV_URL);
  }

  let resolvedCodexAuth;
  if (builders.has('codex-agent') && process.env.HH_EVAL_CODEX_LIVE === '1') {
    const model = process.env.HH_EVAL_MODEL || 'gpt-6.2-sol';
    if (!validModel(model)) throw Error('Invalid HH_EVAL_MODEL identifier');
    metadata.evalModel = model;
    const candidateAuth = process.env.HH_EVAL_CODEX_AUTH
      ? resolve(process.env.HH_EVAL_CODEX_AUTH)
      : join(homedir(), '.codex', 'auth.json');
    const authHash = await optionalDigest(candidateAuth);
    if (authHash) {
      resolvedCodexAuth = candidateAuth;
      metadata.codexAuthPresent = true;
    }
  }

  if (builders.has('upgrade-gate')) {
    if (process.env.HH_EVAL_UPGRADE_BEFORE && process.env.HH_EVAL_UPGRADE_AFTER) {
      metadata.upgradeBeforeHash = await optionalDigest(
        resolve(process.env.HH_EVAL_UPGRADE_BEFORE),
      );
      metadata.upgradeAfterHash = await optionalDigest(resolve(process.env.HH_EVAL_UPGRADE_AFTER));
    }
  }

  function environmentFor({ environment }) {
    if (environment.builder === 'main' && process.env.HH_EVAL_RUNTIME_CONFIG)
      return {
        HH_EVAL_PROFILE: process.env.HH_EVAL_PROFILE,
        HH_EVAL_RUNTIME_CONFIG: resolve(process.env.HH_EVAL_RUNTIME_CONFIG),
      };
    if (environment.builder === 'decision')
      return decisionConfig
        ? { HH_EVAL_DECISION_CONFIG: resolve(decisionConfig) }
        : { HH_EVAL_JEV_URL: process.env.HH_EVAL_JEV_URL };
    if (environment.builder === 'codex-agent') {
      const env = {};
      if (process.env.HH_EVAL_RUNTIME_CONFIG) {
        env.HH_EVAL_RUNTIME_CONFIG = resolve(process.env.HH_EVAL_RUNTIME_CONFIG);
        if (process.env.HH_EVAL_PROFILE) env.HH_EVAL_PROFILE = process.env.HH_EVAL_PROFILE;
      }
      if (decisionConfig) env.HH_EVAL_DECISION_CONFIG = resolve(decisionConfig);
      else if (process.env.HH_EVAL_JEV_URL) env.HH_EVAL_JEV_URL = process.env.HH_EVAL_JEV_URL;
      if (process.env.HH_EVAL_CODEX_LIVE === '1') {
        env.HH_EVAL_CODEX_LIVE = '1';
        if (process.env.HH_EVAL_MODEL) env.HH_EVAL_MODEL = process.env.HH_EVAL_MODEL;
        if (resolvedCodexAuth) env.HH_EVAL_CODEX_AUTH = resolvedCodexAuth;
      }
      return env;
    }
    if (
      environment.builder === 'upgrade-gate' &&
      process.env.HH_EVAL_UPGRADE_BEFORE &&
      process.env.HH_EVAL_UPGRADE_AFTER
    ) {
      return {
        HH_EVAL_UPGRADE_BEFORE: resolve(process.env.HH_EVAL_UPGRADE_BEFORE),
        HH_EVAL_UPGRADE_AFTER: resolve(process.env.HH_EVAL_UPGRADE_AFTER),
      };
    }
    return {};
  }

  return { metadata, environmentFor };
}
