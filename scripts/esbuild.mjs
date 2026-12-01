import { existsSync, globSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptsDir, '..');

async function resolveEsbuild() {
  const platformPkg = `@esbuild/${process.platform}-${process.arch}`;
  const localRequire = createRequire(join(repoRoot, 'package.json'));
  try {
    localRequire.resolve(`${platformPkg}/package.json`);
    return await import('esbuild');
  } catch {}
  if (!process.env.ESBUILD_BINARY_PATH && process.platform !== 'win32') {
    const cachedBins = globSync('esbuild-*/package/bin/esbuild', { cwd: join(homedir(), '.cache') });
    if (cachedBins.length > 0) {
      process.env.ESBUILD_BINARY_PATH = join(homedir(), '.cache', cachedBins[0]);
    }
  }
  if (process.env.ESBUILD_BINARY_PATH && existsSync(process.env.ESBUILD_BINARY_PATH)) {
    return await import('esbuild');
  }
  const searchRoots = [
    resolve(repoRoot, '.references/rsi/deepseek-harness/node_modules/.pnpm'),
    resolve(repoRoot, '../rsiversi/.references/rsi/deepseek-harness/node_modules/.pnpm'),
  ];
  for (const pnpmRoot of searchRoots) {
    if (!existsSync(pnpmRoot)) continue;
    for (const entry of globSync('esbuild@*/node_modules/esbuild/lib/main.js', { cwd: pnpmRoot })) {
      const candidateMain = join(pnpmRoot, entry);
      const candidateRequire = createRequire(candidateMain);
      try {
        candidateRequire.resolve(`${platformPkg}/package.json`);
        return await import(pathToFileURL(candidateMain).href);
      } catch {}
    }
  }
  return await import('esbuild');
}

const esbuild = await resolveEsbuild();
export const build = esbuild.build;
export const transform = esbuild.transform;
export default esbuild;
