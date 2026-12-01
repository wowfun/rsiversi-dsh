import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

function sriSha256(bytes) {
  return `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
}

function hexSha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Inspects enabled third-party DSH plugin directories and produces governed `WebModuleGraph` v4
 * descriptors (`abi: "dsh-cjs-v1"`) so client bundles execute strictly under `HostProfileDocument`
 * enablement, `PackageLease` pinning, and `reload_required` fencing.
 */
export async function collectDshWebModules(enabledPluginDirs) {
  const descriptors = [];
  for (const rawDir of enabledPluginDirs) {
    const dir = resolve(rawDir);
    const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    const clientExport = manifest.exports?.['./client'];
    const clientRel = typeof clientExport === 'string'
      ? clientExport
      : typeof clientExport?.default === 'string'
        ? clientExport.default
        : manifest.dsh?.client?.entry;
    if (!clientRel) continue;
    const entryPath = resolve(dir, clientRel);
    const rel = relative(dir, entryPath).replaceAll('\\', '/');
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`DSH client entry escaped package root: ${manifest.name}`);
    }
    const scriptBytes = await readFile(entryPath);
    const styles = [];
    for (const styleRel of manifest.dsh?.client?.styles ?? []) {
      const stylePath = resolve(dir, styleRel);
      const styleSafeRel = relative(dir, stylePath).replaceAll('\\', '/');
      if (styleSafeRel.startsWith('..') || isAbsolute(styleSafeRel)) {
        throw new Error(`DSH client stylesheet escaped package root: ${manifest.name}`);
      }
      const cssBytes = await readFile(stylePath);
      styles.push({
        path: styleSafeRel,
        bytes: cssBytes.length,
        sha256: hexSha256(cssBytes),
        integrity: sriSha256(cssBytes),
      });
    }
    descriptors.push({
      id: manifest.name,
      version: manifest.version,
      abi: 'dsh-cjs-v1',
      entry: rel,
      bytes: scriptBytes.length,
      sha256: hexSha256(scriptBytes),
      integrity: sriSha256(scriptBytes),
      inject: Array.isArray(manifest.dsh?.client?.inject) ? [...manifest.dsh.client.inject] : [],
      styles,
    });
  }
  return descriptors;
}
