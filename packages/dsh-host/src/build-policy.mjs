import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { npmImportFlags, registryUrl } from '../../rsi-dsh-cordis/src/registry/npm-install.mjs';
import { runtimeEnvironment } from '../../rsi-dsh-cordis/src/runtime/node.mjs';

const LIFECYCLE_SCRIPT_KEYS = Object.freeze(['preinstall', 'install', 'postinstall', 'prepare']);

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Canonical SHA-256 over lifecycle build scripts declared in package.json. */
export function computeScriptsManifestSha256(manifest) {
  const scripts = manifest?.scripts && typeof manifest.scripts === 'object' ? manifest.scripts : {};
  const picked = {};
  for (const key of LIFECYCLE_SCRIPT_KEYS) {
    if (typeof scripts[key] === 'string' && scripts[key].length > 0) {
      picked[key] = scripts[key];
    }
  }
  return sha256Hex(JSON.stringify(picked));
}

export function hasLifecycleScripts(manifest) {
  const scripts = manifest?.scripts && typeof manifest.scripts === 'object' ? manifest.scripts : {};
  return LIFECYCLE_SCRIPT_KEYS.some(key => typeof scripts[key] === 'string' && scripts[key].length > 0);
}

/** Exact 4-tuple build-approval identity: any version, archive, or script change invalidates prior approval. */
export function formatBuildTupleKey({ name, version, tarballSha256, scriptsManifestSha256 }) {
  if (
    typeof name !== 'string' || !name || /[*?#]/.test(name) ||
    typeof version !== 'string' || !version || /[*?#]/.test(version) ||
    !/^[a-f0-9]{64}$/.test(tarballSha256) ||
    !/^[a-f0-9]{64}$/.test(scriptsManifestSha256)
  ) {
    throw new Error('Invalid 4-tuple build identity');
  }
  return `${name}@${version}#tar:${tarballSha256}#scripts:${scriptsManifestSha256}`;
}

/**
 * Evaluates and updates durable 4-tuple build approvals in `<profile>/build-approvals.json`.
 * Never trusts bare package names or versionless approvals across upgrades.
 */
export class FourTupleBuildPolicy {
  #filePath;

  constructor(profileDir) {
    this.#filePath = join(profileDir, 'build-approvals.json');
  }

  async load() {
    try {
      const text = await readFile(this.#filePath, 'utf8');
      if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('Build approvals exceed 1 MiB');
      const parsed = JSON.parse(text);
      if (!parsed || parsed.version !== 1 || typeof parsed.allowBuilds !== 'object' || Array.isArray(parsed.allowBuilds)) {
        throw new Error('Invalid build-approvals.json envelope');
      }
      return parsed;
    } catch (error) {
      if (error?.code === 'ENOENT') return { version: 1, allowBuilds: {} };
      throw error;
    }
  }

  async save(doc) {
    const encoded = JSON.stringify(doc, null, 2) + '\n';
    if (Buffer.byteLength(encoded) > 1024 * 1024) throw new Error('Build approvals exceed 1 MiB');
    await mkdir(dirname(this.#filePath), { recursive: true });
    await writeFile(this.#filePath, encoded, { mode: 0o600 });
  }

  /** Inspects a candidate package archive + manifest; records `"pending"` if unapproved. */
  async evaluateCandidate({ name, version, tarballBytes, manifest }) {
    const tarballSha256 = sha256Hex(tarballBytes);
    const scriptsManifestSha256 = computeScriptsManifestSha256(manifest);
    const tuple = { name, version, tarballSha256, scriptsManifestSha256 };
    const key = formatBuildTupleKey(tuple);
    if (!hasLifecycleScripts(manifest)) {
      return { status: 'no-scripts', key, tuple };
    }
    const doc = await this.load();
    const current = doc.allowBuilds[key];
    if (current === true) {
      return { status: 'approved', key, tuple };
    }
    if (current === false) {
      return { status: 'denied', key, tuple };
    }
    // Any previously approved older version/tarball/scripts tuple does NOT match `key`.
    const supersededKeys = Object.keys(doc.allowBuilds).filter(
      existing => existing.startsWith(`${name}@`) && existing !== key && doc.allowBuilds[existing] === true,
    );
    doc.allowBuilds[key] = 'pending';
    await this.save(doc);
    return {
      status: 'reapproval-required',
      key,
      tuple,
      supersededKeys,
    };
  }

  /** Explicitly approves or denies an exact pending 4-tuple key. */
  async decide(key, approved) {
    if (typeof approved !== 'boolean') throw new Error('Decision must be boolean');
    const doc = await this.load();
    if (!Object.hasOwn(doc.allowBuilds, key)) {
      throw Object.assign(new Error(`stale-approval: ${key}`), { code: 'stale-approval' });
    }
    doc.allowBuilds[key] = approved;
    await this.save(doc);
    return { key, approved };
  }
}

/**
 * Stages/installs a tarball or package spec using an explicit Node executable and scrubbed environment
 * (`PATH=""` safe) with mandatory `--ignore-scripts`. Lifecycle scripts NEVER execute during stage/install.
 */
export async function stagePackageWithIgnoreScripts({
  nodeExecutable,
  npmCliPath,
  workDir,
  spec,
  registry = 'https://registry.npmjs.org/',
  signal,
}) {
  if (!npmImportFlags.includes('--ignore-scripts')) {
    throw new Error('Mandatory --ignore-scripts flag missing');
  }
  const stageRoot = join(workDir, 'stage');
  const homeDir = join(workDir, 'home');
  const cacheDir = join(workDir, 'cache');
  await rm(stageRoot, { recursive: true, force: true });
  await mkdir(stageRoot, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  await writeFile(
    join(stageRoot, 'package.json'),
    JSON.stringify({ name: 'rsi-dsh-stage', version: '0.0.0', private: true }, null, 2) + '\n',
  );
  const npmrc = join(workDir, 'npmrc');
  const globalNpmrc = join(workDir, 'global-npmrc');
  await writeFile(npmrc, `registry=${registryUrl(registry)}\nignore-scripts=true\n`);
  await writeFile(globalNpmrc, '');

  // Deliberately omit ambient PATH: only the explicit Node executable runs npm-cli.js.
  const env = {
    ...runtimeEnvironment(process.env),
    HOME: homeDir,
    USERPROFILE: homeDir,
    npm_config_userconfig: npmrc,
    npm_config_globalconfig: globalNpmrc,
    npm_config_cache: cacheDir,
    npm_config_ignore_scripts: 'true',
  };

  await new Promise((resolve, reject) => {
    const child = spawn(
      nodeExecutable,
      [npmCliPath, 'install', ...npmImportFlags, '--', spec],
      { cwd: stageRoot, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    let killed = false;
    const onAbort = () => {
      killed = true;
      child.kill();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    for (const s of [child.stdout, child.stderr]) {
      s.on('data', chunk => {
        output = (output + chunk.toString('utf8')).slice(-8192);
      });
    }
    child.once('error', reject);
    child.once('close', code => {
      signal?.removeEventListener('abort', onAbort);
      if (killed) reject(new Error('Staging cancelled'));
      else if (code !== 0) reject(new Error(`npm stage failed (${code}): ${output}`));
      else resolve();
    });
  });

  return { stageRoot };
}
