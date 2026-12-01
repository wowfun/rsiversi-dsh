import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { supportsNode } from '../../rsi-dsh-cordis/src/runtime/node.mjs';
import { Peer } from '../../rsi-dsh-cordis/src/runtime/transport.mjs';
import { createDshHost } from './index.mjs';

if (!supportsNode(process.version)) {
  throw new Error('Node >=22.18.0 required');
}

for (const name of ['log', 'info', 'debug', 'warn', 'error']) {
  console[name] = (...args) =>
    process.stderr.write(args.map(v => (typeof v === 'string' ? v : JSON.stringify(v))).join(' ') + '\n');
}

const [generation, configPath] = process.argv.slice(2);
if (!generation) {
  throw new Error('generation argument is required');
}

let config = {};
if (configPath) {
  const filePath = resolve(configPath);
  if ((await stat(filePath)).size > 64 * 1024) {
    throw new Error('dsh-host configuration exceeds 64 KiB');
  }
  config = JSON.parse(await readFile(filePath, 'utf8'));
}

let peer;
const host = createDshHost({
  hostId: config.hostId ?? 'dsh',
  profileDir: config.profileDir ?? null,
  packagesProvider: () => config.packages ?? [],
  sessionLogEnabled: Boolean(config.sessionLogEnabled),
  request: (method, payload, signal) => peer.request(method, payload, { signal }),
});

peer = new Peer({
  input: process.stdin,
  output: process.stdout,
  generation,
  onClose: async () => {
    await host.close();
    process.stdin.destroy();
    process.exitCode = 0;
  },
  handler: async (method, args, signal) => {
    if (method === 'extension.hello') {
      if (args?.protocol !== 3) {
        throw new Error(`incompatible extension transport protocol v${args?.protocol}; rsi.extension.transport v3 is required`);
      }
      return { protocol: 3 };
    }
    if (method === 'extension.ping') return null;
    if (method === 'extension.close') {
      await host.close();
      return null;
    }
    return host.handle(method, args, signal);
  },
});
