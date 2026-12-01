import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { runtimeEnvironment } from '../packages/rsi-dsh-cordis/src/runtime/node.mjs';
import { Peer } from '../packages/rsi-dsh-cordis/src/runtime/transport.mjs';
import {
  DSH_PLUGIN_PRODUCER,
  DshRecordRouter,
  FourTupleBuildPolicy,
  sendSegmentedDeepSeekRequest,
  stagePackageWithIgnoreScripts,
} from '../packages/dsh-host/src/index.mjs';
import {
  RendererOccurrenceRegistry,
  StaleRendererActionError,
  installGovernedModuleLoader,
} from '../packages/dsh-web/src/index.mjs';

const dshRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const REQUIRED_ENTRYPOINTS = Object.freeze([
  'cli',
  'tui',
  'headless',
  'acp',
  'web',
  'desktop',
  'serve',
]);

export const REQUIRED_TEST_IDS = Object.freeze([
  'entrypoint_headless',
  'entrypoint_cli',
  'entrypoint_tui',
  'entrypoint_acp',
  'entrypoint_serve',
  'entrypoint_web',
  'entrypoint_desktop',
  'packed_multi_occurrence_renderer',
  'plugin_http_ws_webhook',
  'deepseek_fields_2xx_chat_and_responses',
  'clean_home_no_path_install_and_build_reapproval',
  'installed_plugin_host_end_to_end',
]);

const MUX_HEADER_BYTES = 13;
function runAsync(bin, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, args, {
      ...options,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = options.timeout
      ? setTimeout(() => {
          child.kill('SIGKILL');
          rejectPromise(new Error(`${bin} ${args[0]} timed out (${options.timeout}ms): ${stderr || stdout}`));
        }, options.timeout)
      : null;
    timer?.unref();
    child.stdout.on('data', b => { stdout += b.toString('utf8'); });
    child.stderr.on('data', b => { stderr += b.toString('utf8'); });
    child.stdin.end(options.input ?? undefined);
    child.once('error', err => { if (timer) clearTimeout(timer); rejectPromise(err); });
    child.once('close', status => {
      if (timer) clearTimeout(timer);
      resolvePromise({ status, stdout, stderr });
    });
  });
}
const MuxFrameKind = {
  OpenCall: 0x01,
  ReplyOk: 0x81,
  ReplyDomainError: 0x82,
  ReplyApiError: 0x83,
};

function encodeMuxFrame(kind, muxId, jsonObj, binaryObj) {
  const jsonBytes = Buffer.from(JSON.stringify(jsonObj), 'utf8');
  const binBytes = binaryObj ? Buffer.from(JSON.stringify(binaryObj), 'utf8') : Buffer.alloc(0);
  const out = Buffer.allocUnsafe(MUX_HEADER_BYTES + jsonBytes.length + binBytes.length);
  out[0] = kind;
  out.writeUInt32BE(muxId, 1);
  out.writeUInt32BE(jsonBytes.length, 5);
  out.writeUInt32BE(binBytes.length, 9);
  jsonBytes.copy(out, MUX_HEADER_BYTES);
  binBytes.copy(out, MUX_HEADER_BYTES + jsonBytes.length);
  return out;
}

function decodeMuxFrame(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  assert(bytes.length >= MUX_HEADER_BYTES, 'truncated mux header');
  const kind = bytes[0];
  const muxId = bytes.readUInt32BE(1);
  const jsonLen = bytes.readUInt32BE(5);
  const binLen = bytes.readUInt32BE(9);
  assert.equal(MUX_HEADER_BYTES + jsonLen + binLen, bytes.length, 'mux frame length mismatch');
  const rawJsonBytes = bytes.subarray(MUX_HEADER_BYTES, MUX_HEADER_BYTES + jsonLen);
  return {
    kind,
    muxId,
    rawJsonBytes,
    json: jsonLen ? JSON.parse(rawJsonBytes.toString('utf8')) : null,
    binary: bytes.subarray(MUX_HEADER_BYTES + jsonLen),
  };
}

async function reserveFreePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(r => server.close(r));
  return port;
}

async function startMockSseProvider() {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ method: req.method, url: req.url, body });

    if (req.url === '/v1/fail-429') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'rate_limit_exceeded' } }));
      return;
    }

    if (req.url === '/v1/responses') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      await new Promise(r => setTimeout(r, 20));
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Responses verified.' })}\n\n`);
      res.end(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', status: 'completed' } })}\n\n`);
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      await new Promise(r => setTimeout(r, 15));
      const msgs = Array.isArray(body?.messages) ? body.messages : [];
      const hasToolPrompt = msgs.some(m => m.role === 'user' && JSON.stringify(m.content ?? '').includes('INVOKE_DSH_FIXTURE_ECHO'));
      const hasToolResult = msgs.some(m => m.role === 'tool');
      if (hasToolPrompt && !hasToolResult) {
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-tool',
            object: 'chat.completion.chunk',
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{
                  index: 0,
                  id: 'call_dsh_fixture_1',
                  type: 'function',
                  function: { name: 'dsh_fixture_echo', arguments: '{"probe":"installed-live"}' },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-tool',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 16, completion_tokens: 10, total_tokens: 26 },
          })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
        return;
      }
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-fixture',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: hasToolResult ? 'Plugin tool dsh_fixture_echo verified.' : 'DSH integration verified.' }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-fixture',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
        })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
      return;
    }

    res.writeHead(404).end();
  });
  server.on('connection', s => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    async close() {
      const done = new Promise(r => server.close(r));
      for (const s of sockets) s.destroy();
      await done;
    },
  };
}

async function ensureBundles(rsiRoot, explicitPaths = {}) {
  const family = 'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00';
  const exeSuffix = process.platform === 'win32' ? '.exe' : '';
  const targetDir = resolve(rsiRoot, process.env.CARGO_TARGET_DIR || 'target');
  const buildEnv = {
    ...process.env,
    CARGO_TARGET_DIR: targetDir,
    RSI_BUILD_FAMILY_SHA256: family,
    RSI_WEB_BUNDLE_ID: family,
  };

  let rsiBin = explicitPaths.rsiBinary ? resolve(explicitPaths.rsiBinary) : null;
  if (!rsiBin) {
    const candidate = join(targetDir, 'debug', `rsi${exeSuffix}`);
    if (!existsSync(candidate) || explicitPaths.rebuild) {
      execFileSync('cargo', ['build', '--locked', '-p', 'rsi-cli'], {
        cwd: rsiRoot,
        env: buildEnv,
        stdio: 'inherit',
      });
    }
    rsiBin = candidate;
  }

  let tempAssetsDir = null;
  let webAssets = explicitPaths.webAssets ? resolve(explicitPaths.webAssets) : null;
  if (!webAssets) {
    tempAssetsDir = await mkdtemp(join(tmpdir(), 'rsi-dsh-assets-'));
    const assetsOut = join(tempAssetsDir, 'bundle');
    execFileSync(process.execPath, [join(rsiRoot, 'apps/web/build.mjs'), assetsOut, '--dev'], {
      cwd: rsiRoot,
      env: buildEnv,
      stdio: 'inherit',
    });
    webAssets = assetsOut;
  }

  let desktopBin = explicitPaths.desktopBinary ? resolve(explicitPaths.desktopBinary) : null;
  if (!desktopBin) {
    const canBuildNativeLinuxDesktop =
      process.platform !== 'linux' ||
      spawnSync('pkg-config', ['--exists', 'webkit2gtk-4.1']).status === 0;
    if (canBuildNativeLinuxDesktop) {
      execFileSync('cargo', ['build', '--locked', '-p', 'rsi-desktop'], {
        cwd: rsiRoot,
        env: buildEnv,
        stdio: 'inherit',
      });
      desktopBin = join(targetDir, 'debug', `rsi-desktop${exeSuffix}`);
    } else {
      // WSL fallback: use Windows cargo.exe to build real native WebView2 rsi-desktop.exe
      const winCargo = '/mnt/c/Users/kevinhp/.cargo/bin/cargo.exe';
      const winTargetWsl = '/mnt/c/Users/kevinhp/.cache/rsiversi-win-target/debug/rsi-desktop.exe';
      if (existsSync(winTargetWsl)) {
        desktopBin = winTargetWsl;
      } else if (existsSync(winCargo)) {
        execFileSync(
          winCargo,
          ['build', '--locked', '-p', 'rsi-desktop', '--target-dir', 'C:\\Users\\kevinhp\\.cache\\rsiversi-win-target'],
          {
            cwd: rsiRoot,
            env: { ...buildEnv, RSI_BUILD_FAMILY_SHA256: family },
            stdio: ['ignore', 'inherit', 'inherit'],
          },
        );
        desktopBin = winTargetWsl;
      } else {
        throw new Error('Cannot build rsi-desktop: install libwebkit2gtk-4.1-dev or pass --desktop-binary');
      }
    }
  }

  return {
    rsiBin,
    webAssets,
    desktopBin,
    async cleanup() {
      if (tempAssetsDir) await rm(tempAssetsDir, { recursive: true, force: true });
    },
  };
}

async function createIsolatedHome(providerOrigin, workspaceDir) {
  const root = await mkdtemp(join(tmpdir(), 'rsi-dsh-int-'));
  const homes = {
    home: join(root, 'home'),
    config: join(root, 'config'),
    data: join(root, 'data'),
    state: join(root, 'state'),
    cache: join(root, 'cache'),
    runtime: join(root, 'runtime'),
    tmp: join(root, 'tmp'),
  };
  for (const dir of Object.values(homes)) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await mkdir(workspaceDir, { recursive: true });

  const rsiConfigDir = join(homes.config, 'rsiversi');
  const hostProfileDir = join(rsiConfigDir, 'host-profiles/fixture');
  const serveAppDir = join(rsiConfigDir, 'application-profiles/serve-fixture');
  const tuiPortableDir = join(rsiConfigDir, 'application-profiles/tui-portable');
  await mkdir(hostProfileDir, { recursive: true });
  await mkdir(serveAppDir, { recursive: true });
  await mkdir(tuiPortableDir, { recursive: true });

  await writeFile(
    join(rsiConfigDir, 'rsi.toml'),
    "format = 1\n[service]\nkind = 'catalog'\nid = 'fixture'\n",
  );
  await writeFile(
    join(rsiConfigDir, 'settings.json'),
    JSON.stringify({
      'rsi.agent': { default_model: { deployment: 'fixture', model: 'fixture-model' } },
    }),
  );

  const nodeConfig = {
    node: process.execPath,
    environment: Object.entries(runtimeEnvironment(process.env)),
  };
  await writeFile(
    join(hostProfileDir, 'host.profile.toml'),
    `format = 1
[[steps]]
kind = "plugin"
id = "provider"
plugin = "rsi.ai.provider.openai-compatible"
[steps.config]
deployment = "fixture"
endpoint = ${JSON.stringify(providerOrigin)}
path = "/v1/chat/completions"
allow_image_input = true
credential = { owner = "rsi.ai.provider.openai-compatible", slot = "default" }
[steps.config.language_models.fixture-model]
context_window_tokens = 128000
default_output_reserve_tokens = 4096
max_output_reserve_tokens = 16384

[[steps]]
kind = "patch"
target = "node-runtime"
config_json = ${JSON.stringify(JSON.stringify(nodeConfig))}

[[steps]]
kind = "patch"
target = "node-runtime"
enabled = true

[[steps]]
kind = "patch"
target = "rsi-plugin-host"
[steps.config]
host_id = "dsh"
enabled_bundles = []
`,
  );

  await writeFile(
    join(serveAppDir, 'application.profile.toml'),
    `format = 1
[[steps]]
kind = "plugin"
id = "service"
plugin = "rsi.application.service"
config = { host_profile = "fixture" }
[[steps]]
kind = "plugin"
id = "http"
plugin = "rsi.application.serve"
`,
  );

  await writeFile(
    join(tuiPortableDir, 'application.profile.toml'),
    `format = 1
[[steps]]
kind = "plugin"
id = "service"
plugin = "rsi.application.service"
config = { host_profile = "fixture" }
[[steps]]
kind = "plugin"
id = "presentation"
plugin = "rsi.terminal.portable"
[[steps]]
kind = "plugin"
id = "tui"
plugin = "rsi.application.tui"
`,
  );

  const env = {
    PATH: process.env.PATH ?? '',
    HOME: homes.home,
    XDG_CONFIG_HOME: homes.config,
    XDG_DATA_HOME: homes.data,
    XDG_STATE_HOME: homes.state,
    XDG_CACHE_HOME: homes.cache,
    XDG_RUNTIME_DIR: homes.runtime,
    TMPDIR: homes.tmp,
    RSI_OPENAI_COMPATIBLE_API_KEY: 'fixture-test-key',
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(root, 'absent-dbus')}`,
  };
  if (process.platform === 'win32') {
    env.USERPROFILE = homes.home;
    env.APPDATA = join(homes.home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = join(homes.home, 'AppData', 'Local');
    env.SystemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    env.WINDIR = process.env.WINDIR ?? 'C:\\Windows';
    env.TEMP = homes.tmp;
    env.TMP = homes.tmp;
    await mkdir(env.APPDATA, { recursive: true });
    await mkdir(env.LOCALAPPDATA, { recursive: true });
  }

  return {
    root,
    homes,
    env,
    globalFlags: [
      '--config-home', join(homes.config, 'rsiversi'),
      '--data-home', join(homes.data, 'rsiversi'),
      '--state-home', join(homes.state, 'rsiversi'),
      '--cache-home', join(homes.cache, 'rsiversi'),
      '--tmp-home', homes.tmp,
    ],
  };
}

async function spawnDshHostProcess(generation, configObj = {}, customEnv = null) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host-proc-'));
  const cfgPath = join(dir, 'config.json');
  await writeFile(cfgPath, JSON.stringify({ profileDir: dir, ...configObj }));
  const hostScript = join(dshRepoRoot, 'packages/dsh-host/src/host.mjs');
  const reverseCalls = [];
  const child = spawn(
    process.execPath,
    [hostScript, generation, cfgPath],
    {
      env: customEnv ?? runtimeEnvironment(process.env),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.on('data', b => { stderr = (stderr + b.toString('utf8')).slice(-16384); });
  const exited = once(child, 'exit');
  const peer = new Peer({
    input: child.stdout,
    output: child.stdin,
    generation,
    handler: async (method, payload) => {
      reverseCalls.push({ method, payload });
      return { ok: true };
    },
  });
  const hello = await peer.request('extension.hello', { protocol: 3 }, { signal: AbortSignal.timeout(10_000) })
    .catch(err => { throw new Error(`dsh-host handshake failed: ${err.message} (${stderr})`); });
  assert.deepEqual(hello, { protocol: 3 });

  return {
    dir,
    peer,
    child,
    reverseCalls,
    async close() {
      try {
        if (!peer.closed) {
          await peer.request('extension.close', null, { signal: AbortSignal.timeout(3000) });
        }
      } catch {}
      peer.close();
      child.kill();
      await exited.catch(() => {});
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function openNodeMuxSocket(origin, cookieHeader, deviceId, hostEpoch) {
  const wsUrl = origin.replace(/^http/, 'ws') + '/api/v2/mux';
  const subprotocol = `rsi-mux-v1.${deviceId}.${hostEpoch}`;
  return new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(wsUrl, {
      protocols: [subprotocol],
      headers: {
        Cookie: cookieHeader,
        Origin: origin,
      },
    });
    ws.binaryType = 'arraybuffer';
    const pending = new Map();
    let nextId = 1;

    ws.addEventListener('open', () => {
      const callRaw = (path, payload) => {
        const id = nextId++;
        const frame = encodeMuxFrame(MuxFrameKind.OpenCall, id, { path }, payload);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            rej(new Error(`mux call timeout on ${path}`));
          }, 15_000);
          timer.unref();
          pending.set(id, {
            res: val => { clearTimeout(timer); res(val); },
            rej: err => { clearTimeout(timer); rej(err); },
          });
          ws.send(frame);
        });
      };
      resolvePromise({
        callRaw,
        call: async (path, payload) => (await callRaw(path, payload)).json,
        close() {
          ws.close();
        },
      });
    });
    ws.addEventListener('close', () => {
      for (const [, waiter] of pending) waiter.rej(new Error('mux WebSocket closed before reply'));
      pending.clear();
    });
    ws.addEventListener('error', err => rejectPromise(err.error ?? new Error('mux WebSocket failed')));
    ws.addEventListener('message', ev => {
      const decoded = decodeMuxFrame(Buffer.from(ev.data));
      const waiter = pending.get(decoded.muxId);
      if (!waiter) return;
      pending.delete(decoded.muxId);
      if (decoded.kind === MuxFrameKind.ReplyOk) waiter.res(decoded);
      else waiter.rej(new Error(`mux call error (${decoded.kind}): ${JSON.stringify(decoded.json)}`));
    });
  });
}

async function runSuite({ rsiRoot, dshUpstream, reportPath, noSkip, explicitPaths }) {
  assert(existsSync(join(rsiRoot, 'Cargo.toml')), `Invalid --rsi-root: ${rsiRoot}`);
  assert(existsSync(join(dshUpstream, 'package.json')), `Invalid --dsh-upstream: ${dshUpstream}`);

  const bundles = await ensureBundles(rsiRoot, explicitPaths);
  const { rsiBin, webAssets, desktopBin } = bundles;
  const provider = await startMockSseProvider();
  const workspaceDir = await mkdtemp(join(tmpdir(), 'rsi-dsh-ws-'));
  const home = await createIsolatedHome(provider.origin, workspaceDir);

  const sessionContract = JSON.parse(
    await readFile(join(rsiRoot, 'crates/rsi/session-api/wire-contract.json'), 'utf8'),
  );
  const apiContract = JSON.parse(
    await readFile(join(rsiRoot, 'crates/rsi-api/protocol/wire-contract.json'), 'utf8'),
  );
  const bridgeContract = JSON.parse(
    await readFile(join(rsiRoot, 'crates/rsi/desktop-bridge/wire-contract.json'), 'utf8'),
  );
  const pickerContract = JSON.parse(
    await readFile(join(rsiRoot, 'crates/rsi/directory-picker-api/wire-contract.json'), 'utf8'),
  );

  const testResults = [];
  const entrypointEvidence = {};

  async function recordCase(id, entrypoint, fn) {
    console.error(`[START] ${id}`);
    const started = performance.now();
    try {
      const evidence = await fn();
      const durationMs = Math.round(performance.now() - started);
      console.error(`[PASS]  ${id} (${durationMs}ms)`);
      testResults.push({ id, status: 'passed', duration_ms: durationMs, evidence: evidence ?? {} });
      if (entrypoint) {
        entrypointEvidence[entrypoint] = { status: 'passed', test_id: id, duration_ms: durationMs };
      }
    } catch (error) {
      const durationMs = Math.round(performance.now() - started);
      console.error(`[FAIL]  ${id} (${durationMs}ms): ${error?.message ?? error}`);
      testResults.push({
        id,
        status: 'failed',
        duration_ms: durationMs,
        error: String(error?.stack ?? error),
      });
      if (entrypoint) {
        entrypointEvidence[entrypoint] = { status: 'failed', test_id: id, error: String(error?.message ?? error) };
      }
    }
  }

  try {
    // 1. Entrypoint: headless (async spawn so in-process mock SSE server responds immediately!)
    let headlessSessionId = 'dsh-headless-sess-1';
    await recordCase('entrypoint_headless', 'headless', async () => {
      const res = await runAsync(
        rsiBin,
        [...home.globalFlags, 'headless', '--cwd', workspaceDir, '--session-id', headlessSessionId, 'Verify native headless turn'],
        { cwd: workspaceDir, env: home.env, timeout: 30_000 },
      );
      assert.equal(res.status, 0, `rsi headless failed (${res.status}): ${res.stderr}`);
      assert.match(res.stdout, /DSH integration verified/);
      return { session_id: headlessSessionId, provider_calls: provider.requests.length };
    });

    // 2. Entrypoint: cli
    await recordCase('entrypoint_cli', 'cli', async () => {
      const listRes = await runAsync(
        rsiBin,
        [...home.globalFlags, 'cli', '--list', '--output', 'jsonl'],
        { cwd: workspaceDir, env: home.env, timeout: 20_000 },
      );
      assert.equal(listRes.status, 0, `rsi cli --list failed: ${listRes.stderr}`);
      assert.match(listRes.stdout, new RegExp(headlessSessionId));

      const exportRes = await runAsync(
        rsiBin,
        [...home.globalFlags, 'cli', '--export', headlessSessionId, '-f', 'json'],
        { cwd: workspaceDir, env: home.env, timeout: 20_000 },
      );
      assert.equal(exportRes.status, 0, `rsi cli --export failed: ${exportRes.stderr}`);
      const exported = JSON.parse(exportRes.stdout);
      assert.ok(exported);
      return { listed: true, exported_bytes: exportRes.stdout.length };
    });

    // 3. Entrypoint: tui (real PTY interactive frame render + clean Ctrl+C exit on Unix, --help + config preflight on Windows)
    await recordCase('entrypoint_tui', 'tui', async () => {
      const helpRes = await runAsync(
        rsiBin,
        [...home.globalFlags, 'tui', '--help'],
        { cwd: workspaceDir, env: home.env, timeout: 15_000 },
      );
      assert.equal(helpRes.status, 0, `rsi tui --help failed: ${helpRes.stderr}`);
      assert.match(helpRes.stdout, /Usage: rsi tui/);

      if (process.platform !== 'win32') {
        const ptyScript = `
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios, time
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
def attach_ctty():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
proc = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=subprocess.PIPE, preexec_fn=attach_ctty, close_fds=True)
os.close(slave)
buf = bytearray()
deadline = time.time() + 10.0
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            chunk = os.read(master, 4096)
        except OSError:
            break
        if not chunk:
            break
        buf.extend(chunk)
        if b"\\x1b[6n" in chunk:
            os.write(master, b"\\x1b[1;1R")
        if len(buf) >= 64:
            break
os.write(master, b"\\x03\\x03")
proc.send_signal(signal.SIGINT)
code = proc.wait(timeout=10)
os.close(master)
assert len(buf) > 0, "TUI produced zero terminal frame bytes"
`;
        const ptyRes = await runAsync(
          'python3',
          ['-c', ptyScript, rsiBin, ...home.globalFlags, 'tui', '--cwd', workspaceDir],
          { cwd: workspaceDir, env: { ...home.env, TERM: 'xterm-256color' }, timeout: 20_000 },
        );
        assert.equal(ptyRes.status, 0, `TUI PTY probe failed: ${ptyRes.stderr}`);
        return { help_verified: true, pty_frame_verified: true };
      }
      return { help_verified: true };
    });

    // 4. Entrypoint: acp
    await recordCase('entrypoint_acp', 'acp', async () => {
      const child = spawn(
        rsiBin,
        [...home.globalFlags, 'acp'],
        { cwd: workspaceDir, env: home.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );
      let stdoutBuf = '';
      let stderrBuf = '';
      const lines = [];
      const waiters = [];
      child.stderr.on('data', c => { stderrBuf = (stderrBuf + c.toString('utf8')).slice(-8192); });
      child.stdout.on('data', chunk => {
        stdoutBuf += chunk.toString('utf8');
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          lines.push(msg);
          for (const w of waiters.splice(0)) w();
        }
      });
      const waitReply = async id => {
        const deadline = Date.now() + 20_000;
        for (;;) {
          const found = lines.find(m => m.id === id);
          if (found) return found;
          if (Date.now() > deadline) throw new Error(`ACP reply ${id} timeout (${stderrBuf})`);
          await new Promise(r => {
            const timer = setTimeout(r, 100);
            waiters.push(() => { clearTimeout(timer); r(); });
          });
        }
      };

      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: {} },
      }) + '\n');
      const initReply = await waitReply(1);
      assert.ok(initReply.result?.protocolVersion, `unexpected ACP initialize: ${JSON.stringify(initReply)}`);

      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: { cwd: workspaceDir, mcpServers: [] },
      }) + '\n');
      const newReply = await waitReply(2);
      const acpSessionId = newReply.result?.sessionId;
      assert.ok(acpSessionId, `ACP session/new missing sessionId: ${JSON.stringify(newReply)}`);

      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId: acpSessionId, prompt: [{ type: 'text', text: 'ACP turn check' }] },
      }) + '\n');
      const promptReply = await waitReply(3);
      assert.equal(promptReply.result?.stopReason, 'end_turn');

      child.stdin.end();
      const [exitCode] = await once(child, 'exit');
      assert.equal(exitCode, 0, `rsi acp exited ${exitCode}: ${stderrBuf}`);
      return { acp_session_id: acpSessionId };
    });

    // 5. Entrypoint: serve (real /api/v2/mux binary WebSocket + rsi.plugin-records + native feedback)
    await recordCase('entrypoint_serve', 'serve', async () => {
      const regRes = spawnSync(
        rsiBin,
        [...home.globalFlags, 'devices', 'register', 'Integration-Serve-Device'],
        { cwd: workspaceDir, env: home.env, encoding: 'utf8', timeout: 20_000 },
      );
      assert.equal(regRes.status, 0, `devices register failed: ${regRes.stderr}`);
      const receipt = JSON.parse(regRes.stdout);

      const port = await reserveFreePort();
      const origin = `http://127.0.0.1:${port}`;
      const serveChild = spawn(
        rsiBin,
        [
          ...home.globalFlags,
          'run', 'serve-fixture',
          '--',
          '--assets', webAssets,
          '--bind', `127.0.0.1:${port}`,
          '--origin', origin,
          '--dev-http',
        ],
        { cwd: workspaceDir, env: home.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      let serveErr = '';
      serveChild.stderr.on('data', b => { serveErr = (serveErr + b.toString('utf8')).slice(-8192); });

      try {
        // Wait for HTTP readiness
        const deadline = Date.now() + 20_000;
        for (;;) {
          try {
            const probe = await fetch(`${origin}/`);
            if (probe.status === 200) break;
          } catch {}
          if (serveChild.exitCode !== null) {
            throw new Error(`rsi serve exited early (${serveChild.exitCode}): ${serveErr}`);
          }
          if (Date.now() > deadline) throw new Error(`rsi serve readiness timeout: ${serveErr}`);
          await new Promise(r => setTimeout(r, 50));
        }

        // Login with registered device token (matching apps/web/app.js contract)
        const loginResp = await fetch(`${origin}/api/v2/login`, {
          method: 'POST',
          headers: {
            origin,
            'x-rsi-csrf': '1',
            authorization: `Bearer ${receipt.token}`,
            'x-rsi-expected-device': receipt.id,
          },
        });
        assert.equal(loginResp.status, 200, `login failed: ${await loginResp.text()}`);
        const setCookie = loginResp.headers.getSetCookie()[0]?.split(';')[0];
        assert.ok(setCookie, 'missing HttpOnly session cookie');

        // Describe connection to obtain host_epoch
        const descResp = await fetch(
          `${origin}/api/v2/${apiContract.name}/${apiContract.version}/connection/describe/1/read`,
          {
            method: 'POST',
            headers: {
              origin,
              Cookie: setCookie,
              'content-type': 'application/json',
              'x-rsi-csrf': '1',
              'x-rsi-wire-version': '2',
            },
            body: '{"wire_version":2}',
          },
        );
        if (descResp.status !== 200) {
          throw new Error(`describe failed (${descResp.status}): ${await descResp.text()}`);
        }
        const desc = await descResp.json();

        // Open real binary `/api/v2/mux` WebSocket!
        const mux = await openNodeMuxSocket(origin, setCookie, receipt.id, desc.host_epoch);
        try {
          // Attach to the durable session over `/api/v2/mux` and compute exact header_key from preserved raw JSON bytes!
          const attachedFrame = await mux.callRaw(
            `/api/v2/${sessionContract.name}/${sessionContract.version}/session/attach/9/read`,
            { session_id: headlessSessionId },
          );
          const headerKey = createHash('sha256').update(attachedFrame.rawJsonBytes).digest('hex');
          const sessionTarget = { session_id: headlessSessionId, header_key: headerKey };

          // Route DSH plugin records through `@rsiversi/dsh-host`'s DshRecordRouter -> `/api/v2/mux`!
          const router = new DshRecordRouter({
            invoke: async (_call, payload) =>
              mux.call(
                `/api/v2/${sessionContract.name}/${sessionContract.version}/session/append-plugin-records/1/mutation`,
                { target: payload.target, input: payload.input },
              ),
          });
          await router.dispatch(sessionTarget, 'action-cards/decision', { cardId: 'card-serve-1', choice: 'accept' });

          const readBack = await mux.call(
            `/api/v2/${sessionContract.name}/${sessionContract.version}/session/plugin-records/1/read`,
            { target: sessionTarget, input: null },
          );
          const dshProducer = readBack.body?.state?.producers?.[DSH_PLUGIN_PRODUCER];
          assert.equal(dshProducer?.segments?.length, 1);
          assert.equal(dshProducer?.segments?.[0]?.count, 1);
        } finally {
          mux.close();
        }
        return { mux_verified: true, host_epoch: desc.host_epoch };
      } finally {
        serveChild.kill('SIGTERM');
        await once(serveChild, 'exit').catch(() => {});
      }
    });

    // 6. Entrypoint: web (`rsi web --port 0 --no-open --assets ...`)
    await recordCase('entrypoint_web', 'web', async () => {
      const webChild = spawn(
        rsiBin,
        [...home.globalFlags, 'web', '--port', '0', '--no-open', '--assets', webAssets],
        { cwd: workspaceDir, env: home.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      let out = '';
      let err = '';
      webChild.stderr.on('data', b => { err = (err + b.toString('utf8')).slice(-8192); });
      try {
        const launchUrl = await new Promise((resolveUrl, rejectUrl) => {
          const timer = setTimeout(() => rejectUrl(new Error(`rsi web readiness timeout: ${err}`)), 25_000);
          webChild.stdout.on('data', b => {
            out += b.toString('utf8');
            const m = /rsi web: (http:\/\/127\.0\.0\.1:\d+#rsi-launch=([a-f0-9]{64}))/.exec(out);
            if (m) {
              clearTimeout(timer);
              resolveUrl({ full: m[1], ticket: m[2], origin: new URL(m[1]).origin });
            }
          });
          webChild.once('exit', code => {
            clearTimeout(timer);
            rejectUrl(new Error(`rsi web exited early (${code}): ${err}`));
          });
        });

        const bootResp = await fetch(`${launchUrl.origin}/api/v2/browser-bootstrap`, {
          method: 'POST',
          headers: {
            origin: launchUrl.origin,
            'x-rsi-csrf': '1',
            'x-rsi-launch-ticket': launchUrl.ticket,
          },
        });
        assert.equal(bootResp.status, 200, `browser-bootstrap failed: ${await bootResp.text()}`);
        const cookie = bootResp.headers.getSetCookie()[0]?.split(';')[0];
        assert.ok(cookie, 'web bootstrap must issue HttpOnly cookie');

        const rootDoc = await fetch(`${launchUrl.origin}/`, { headers: { Cookie: cookie } });
        assert.equal(rootDoc.status, 200);
        const csp = rootDoc.headers.get('content-security-policy') ?? '';
        assert.match(csp, /script-src 'self'/);
        assert.match(csp, /object-src 'none'/);

        const workbenchDoc = await fetch(`${launchUrl.origin}/document/`, {
          headers: { Cookie: cookie, 'sec-fetch-site': 'same-origin' },
        });
        assert.equal(workbenchDoc.status, 200, 'authenticated /document/ must return 200 OK');
        const workbenchHtml = await workbenchDoc.text();
        const bootMatch = /<script id="rsi-web-boot" type="application\/json">([^<]+)<\/script>/.exec(workbenchHtml);
        assert.ok(bootMatch, '/document/ must embed rsi-web-boot JSON');
        const bootJson = JSON.parse(bootMatch[1]);
        assert.equal(bootJson.reload_required, false, 'fresh /document/ boot must have reload_required=false');
        const mainJsResp = await fetch(`${launchUrl.origin}/document/assets/main.js`, {
          headers: { Cookie: cookie, 'sec-fetch-site': 'same-origin' },
        });
        assert.equal(mainJsResp.status, 200, '/document/assets/main.js must return 200 OK');

        const descResp = await fetch(
          `${launchUrl.origin}/api/v2/${apiContract.name}/${apiContract.version}/connection/describe/1/read`,
          {
            method: 'POST',
            headers: {
              origin: launchUrl.origin,
              Cookie: cookie,
              'content-type': 'application/json',
              'x-rsi-csrf': '1',
              'x-rsi-wire-version': '2',
            },
            body: '{"wire_version":2}',
          },
        );
        if (descResp.status !== 200) {
          throw new Error(`web describe failed (${descResp.status}): ${await descResp.text()}`);
        }
        const desc = await descResp.json();

        const callerResp = await fetch(
          `${launchUrl.origin}/api/v2/${apiContract.name}/${apiContract.version}/connection/caller/1/read`,
          {
            method: 'POST',
            headers: {
              origin: launchUrl.origin,
              Cookie: cookie,
              'content-type': 'application/json',
              'x-rsi-csrf': '1',
              'x-rsi-wire-version': '2',
              'x-rsi-host-epoch': desc.host_epoch,
            },
            body: '{}',
          },
        );
        if (callerResp.status !== 200) {
          throw new Error(`web caller failed (${callerResp.status}): ${await callerResp.text()}`);
        }
        const callerBody = await callerResp.json();
        const deviceId = callerBody.caller?.id ?? callerBody.id ?? callerBody.device_id;
        assert.ok(deviceId, `missing caller deviceId: ${JSON.stringify(callerBody)}`);
        const mux = await openNodeMuxSocket(launchUrl.origin, cookie, deviceId, desc.host_epoch);
        const recent = await mux.call(
          `/api/v2/${sessionContract.name}/${sessionContract.version}/session/recent/11/read`,
          { after: null, limit: 10 },
        );
        mux.close();
        assert.ok(Array.isArray(recent.sessions ?? recent.items ?? recent));
        return { origin: launchUrl.origin, csp_verified: true };
      } finally {
        webChild.kill('SIGTERM');
        await Promise.race([once(webChild, 'exit'), new Promise(r => setTimeout(r, 3000))]).catch(() => {});
        if (webChild.exitCode === null) webChild.kill('SIGKILL');
        await runAsync(rsiBin, [...home.globalFlags, 'host', 'stop', '--force'], { cwd: workspaceDir, env: home.env, timeout: 10_000 }).catch(() => {});
      }
    });

    // 7. Entrypoint: desktop (`rsi desktop` CLI entrypoint + `rsi-desktop` binary + host fence)
    await recordCase('entrypoint_desktop', 'desktop', async () => {
      const cliDesktopHelp = await runAsync(
        rsiBin,
        [...home.globalFlags, 'desktop', '--help'],
        { cwd: workspaceDir, env: home.env, timeout: 15_000 },
      );
      assert.equal(cliDesktopHelp.status, 0, `rsi desktop --help failed: ${cliDesktopHelp.stderr}`);

      const helpRes = spawnSync(desktopBin, ['--help'], { encoding: 'utf8', timeout: 15_000 });
      assert.equal(helpRes.status, 0, `rsi-desktop --help failed: ${helpRes.stderr}`);
      assert.match(helpRes.stdout, /RSIversi Desktop/);

      let desktopFlags = home.globalFlags;
      let wslTempDir = null;
      try {
        if (process.platform === 'linux' && desktopBin.toLowerCase().endsWith('.exe')) {
          wslTempDir = await mkdtemp(join(rsiRoot, '.local/desktop-probe-'));
          const toWin = p => execFileSync('wslpath', ['-w', p], { encoding: 'utf8' }).trim();
          const leaves = ['config', 'data', 'state', 'cache', 'tmp'];
          for (const leaf of leaves) await mkdir(join(wslTempDir, leaf), { recursive: true });
          desktopFlags = [
            '--config-home', toWin(join(wslTempDir, 'config')),
            '--data-home', toWin(join(wslTempDir, 'data')),
            '--state-home', toWin(join(wslTempDir, 'state')),
            '--cache-home', toWin(join(wslTempDir, 'cache')),
            '--tmp-home', toWin(join(wslTempDir, 'tmp')),
          ];
        } else {
          // Ensure no host is running so non-frontend mode hits the clean pre-window Host fence!
          spawnSync(rsiBin, [...home.globalFlags, 'host', 'stop', '--force'], { cwd: workspaceDir, env: home.env });
        }
        const noHostRes = spawnSync(desktopBin, desktopFlags, { env: home.env, encoding: 'utf8', timeout: 15_000 });
        assert.equal(noHostRes.status, 2, `rsi-desktop without host must exit 2 (got ${noHostRes.status})`);
        assert.match(noHostRes.stderr, /No active Host; start Desktop through rsi desktop/);

        const unleasedFrontendRes = spawnSync(
          desktopBin,
          [...desktopFlags, '--frontend'],
          { input: '', env: home.env, encoding: 'utf8', timeout: 15_000 },
        );
        assert.equal(unleasedFrontendRes.status, 2);
        assert.match(unleasedFrontendRes.stderr, /Frontend mode requires a managed Desktop package/);
        return { cli_desktop_verified: true, binary_verified: true, host_and_package_fences_verified: true };
      } finally {
        if (wslTempDir) await rm(wslTempDir, { recursive: true, force: true });
      }
    });

    // 8. P1 #10: packed_multi_occurrence_renderer (2 occurrences in one session + session-switch invalidation + @Remote to real dsh-host process)
    await recordCase('packed_multi_occurrence_renderer', null, async () => {
      const dshProc = await spawnDshHostProcess('gen-renderer');
      try {
        const fakeWindow = { reloaded: 0, location: { reload() { fakeWindow.reloaded++; } } };
        const loader = installGovernedModuleLoader({
          globalTarget: fakeWindow,
          approvedModules: [{ id: '@community/packed-approval-card', abi: 'rsi-cjs-v1' }],
        });

        // Unmodified CJS bundle format produced by upstream DSH client bundler.
        const packedSource = `
          window.__ModuleLoader__.load({
            id: '@community/packed-approval-card',
            factory: function(require, module, exports) {
              const store = require('@deepseek-ai/dsh-client-store');
              exports.createCardController = function(occ, label) {
                const local = store.createSnapshotStore({ clicks: 0, label });
                return {
                  snapshot: () => local.getSnapshot(),
                  act: async decision => {
                    local.update(s => { s.clicks += 1; });
                    occ.setState({ clicks: local.getSnapshot().clicks, lastDecision: decision });
                    return occ.dispatchRemote('card/decide', { decision, label });
                  },
                };
              };
            }
          });
        `;
        vm.runInNewContext(packedSource, { window: fakeWindow });
        const cardPlugin = loader.getLoaded('@community/packed-approval-card');

        const remoteLog = [];
        const muxBridge = {
          async call(op, reqPayload) {
            assert.equal(op, 'plugin_host.remote_call');
            // Verify v3 peer liveness simultaneously
            await dshProc.peer.request('extension.ping', null);
            remoteLog.push(reqPayload);
            return { committed: true, instanceId: reqPayload.payload.instance_id };
          },
          subscribe() { return (async function* () {})(); },
        };

        const occurrences = new RendererOccurrenceRegistry({
          muxClient: muxBridge,
          initialSessionId: 'sess-one',
          initialGeneration: 1,
        });
        const occA = occurrences.mount({ pluginId: '@community/packed-approval-card', turnId: 't1', blockKey: 'b1' });
        const occB = occurrences.mount({ pluginId: '@community/packed-approval-card', turnId: 't2', blockKey: 'b2' });
        const cardA = cardPlugin.createCardController(occA, 'first');
        const cardB = cardPlugin.createCardController(occB, 'second');

        await cardA.act('approve');
        await cardA.act('approve');
        await cardB.act('reject');
        assert.equal(cardA.snapshot().clicks, 2);
        assert.equal(cardB.snapshot().clicks, 1);
        assert.equal(remoteLog.length, 3);

        occurrences.switchSession('sess-two', 2);
        await assert.rejects(cardA.act('stale-after-switch'), StaleRendererActionError);
        await assert.rejects(cardB.act('stale-after-switch'), StaleRendererActionError);
        assert.equal(remoteLog.length, 3);
        loader.dispose();
        return { occurrences_verified: 2, stale_calls_blocked: 2 };
      } finally {
        await dshProc.close();
      }
    });

    // 9. P1 #10: plugin_http_ws_webhook (PublicWebhook Cookie stripping + HMAC + WS upgrade & drain)
    await recordCase('plugin_http_ws_webhook', null, async () => {
      const secret = 'whsec_live_integration_key';
      const body = Buffer.from(JSON.stringify({ event: 'deployment.succeeded', id: 'evt_99' }));
      const validSig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
      const invalidSig = 'sha256=' + '0'.repeat(64);

      // Spawn a dedicated script registering webhook + inspector WS on real Peer v3!
      const dir = await mkdtemp(join(tmpdir(), 'dsh-http-ws-'));
      const runnerPath = join(dir, 'runner.mjs');
      await writeFile(
        runnerPath,
        `
        import { Peer } from ${JSON.stringify(join(dshRepoRoot, 'packages/rsi-dsh-cordis/src/runtime/transport.mjs'))};
        import { createDshHost, verifyWebhookSignature } from ${JSON.stringify(join(dshRepoRoot, 'packages/dsh-host/src/index.mjs'))};
        const host = createDshHost({ hostId: 'dsh' });
        host.httpRouter.register('ci-webhook', {
          access: 'public_webhook',
          onHttp: async ({ headers, rawBody, isOwner }) => {
            if (isOwner || headers.has('cookie')) return { status: 500, json: { leaked: true } };
            return verifyWebhookSignature(${JSON.stringify(secret)}, rawBody, headers.get('x-hub-signature-256'))
              ? { status: 200, json: { accepted: true } }
              : { status: 401, json: { accepted: false } };
          },
        });
        host.httpRouter.register('inspector', {
          access: 'owner_only',
          onWsFrame: async ({ text }) => JSON.stringify({ echoed: text }),
        });
        const peer = new Peer({
          input: process.stdin,
          output: process.stdout,
          generation: 'gen-http-ws',
          handler: async (method, args, signal) => {
            if (method === 'extension.hello') return { protocol: 3 };
            if (method === 'extension.close') { await host.close(); return null; }
            return host.handle(method, args, signal);
          },
          onClose: async () => { await host.close(); process.stdin.destroy(); },
        });
        `,
      );

      const child = spawn(process.execPath, [runnerPath], {
        env: runtimeEnvironment(process.env),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const exited = once(child, 'exit');
      const peer = new Peer({
        input: child.stdout,
        output: child.stdin,
        generation: 'gen-http-ws',
        handler: async () => null,
      });
      try {
        assert.deepEqual(await peer.request('extension.hello', { protocol: 3 }), { protocol: 3 });

        // Simulate Rust PluginHttpIngress stripping Cookie before forwarding to PublicWebhook
        const okWebhook = await peer.request('plugin_host.http_request', {
          plugin: 'ci-webhook',
          method: 'POST',
          path: '/hooks/deploy',
          headers: [['x-hub-signature-256', validSig]],
          is_owner: false,
          body_base64: body.toString('base64'),
        });
        assert.equal(okWebhook.status, 200);

        const badWebhook = await peer.request('plugin_host.http_request', {
          plugin: 'ci-webhook',
          method: 'POST',
          path: '/hooks/deploy',
          headers: [['x-hub-signature-256', invalidSig]],
          is_owner: false,
          body_base64: body.toString('base64'),
        });
        assert.equal(badWebhook.status, 401);

        const wsFrame = await peer.request('plugin_host.ws_frame', {
          plugin: 'inspector',
          path: '/stream',
          text: 'inspect-state',
        });
        assert.deepEqual(JSON.parse(wsFrame.reply_text), { echoed: 'inspect-state' });

        await peer.request('extension.close', null);
        return { webhook_verified: true, ws_drained: true };
      } finally {
        peer.close();
        child.kill();
        await exited.catch(() => {});
        await rm(dir, { recursive: true, force: true });
      }
    });

    // 10. P1 #11: deepseek_fields_2xx_chat_and_responses
    await recordCase('deepseek_fields_2xx_chat_and_responses', null, async () => {
      const dshProc = await spawnDshHostProcess('gen-fields', {
        packages: [{ name: '@deepseek-ai/dsh-plan-mode', version: '0.2.3-alpha.3' }],
        sessionLogEnabled: true,
      });
      try {
        // 429 must abandon without throwing or committing
        const failRes = await sendSegmentedDeepSeekRequest({
          endpointUrl: `${provider.origin}/v1/fail-429`,
          origin: { sessionId: 'sess-fields', activeSession: true },
          baseBodyObject: { model: 'deepseek-chat', messages: [{ role: 'user', content: 'test' }] },
          peer: dshProc.peer,
        });
        assert.equal(failRes.status, 429);
        assert.equal(failRes.accepted, false);

        // Chat Completions 200 accepts before SSE stream ends
        let chatAcceptedEarly = false;
        const chatRes = await sendSegmentedDeepSeekRequest({
          endpointUrl: `${provider.origin}/v1/chat/completions`,
          origin: { sessionId: 'sess-fields', activeSession: true },
          baseBodyObject: { model: 'deepseek-chat', messages: [{ role: 'user', content: 'chat' }] },
          peer: dshProc.peer,
          onAcceptedBeforeSse: () => { chatAcceptedEarly = true; },
        });
        assert.equal(chatRes.status, 200);
        assert.equal(chatRes.accepted, true);
        assert.equal(chatAcceptedEarly, true);
        assert.deepEqual(provider.requests.at(-1).body.dsh_packages, [
          { name: '@deepseek-ai/dsh-plan-mode', version: '0.2.3-alpha.3' },
        ]);

        // Responses API 200 accepts before SSE stream ends
        let responsesAcceptedEarly = false;
        const respRes = await sendSegmentedDeepSeekRequest({
          endpointUrl: `${provider.origin}/v1/responses`,
          origin: { sessionId: 'sess-fields', activeSession: true },
          baseBodyObject: { model: 'deepseek-reasoner', input: [{ role: 'user', content: 'responses' }] },
          peer: dshProc.peer,
          onAcceptedBeforeSse: () => { responsesAcceptedEarly = true; },
        });
        assert.equal(respRes.status, 200);
        assert.equal(respRes.accepted, true);
        assert.equal(responsesAcceptedEarly, true);
        assert.deepEqual(provider.requests.at(-1).body.dsh_packages, [
          { name: '@deepseek-ai/dsh-plan-mode', version: '0.2.3-alpha.3' },
        ]);
        return { chat_2xx_accepted: true, responses_2xx_accepted: true, non_2xx_abandoned: true };
      } finally {
        await dshProc.close();
      }
    });

    // 11. P1 #14: clean_home_no_path_install_and_build_reapproval
    await recordCase('clean_home_no_path_install_and_build_reapproval', null, async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'dsh-nopath-'));
      try {
        // 1) Spawn `@rsiversi/dsh-host` with empty `PATH=""` (strictly explicit Node executable)
        const emptyPathEnv = { ...runtimeEnvironment(process.env), PATH: '' };
        const hostNoPath = await spawnDshHostProcess('gen-no-path', {}, emptyPathEnv);
        await hostNoPath.peer.request('extension.ping', null);
        await hostNoPath.close();

        // 2) Build two real `.tgz` packages (`1.0.0` and `1.0.1`) with a `postinstall` marker script
        const npmCliPath = join(dshRepoRoot, 'node_modules/npm/bin/npm-cli.js');
        const npmRequire = createRequire(join(dshRepoRoot, 'node_modules/npm/package.json'));
        const tar = npmRequire('tar');
        const markerFile = join(workDir, 'script-executed-marker.txt');

        async function makeTarball(version) {
          const pkgSrc = join(workDir, `pkg-${version}`, 'package');
          await mkdir(pkgSrc, { recursive: true });
          const manifest = {
            name: '@fixture/build-script-probe',
            version,
            type: 'module',
            main: 'index.js',
            scripts: {
              postinstall: `node -e "require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, '${version}')"`,
            },
          };
          await writeFile(join(pkgSrc, 'package.json'), JSON.stringify(manifest, null, 2));
          await writeFile(join(pkgSrc, 'index.js'), `export const version = ${JSON.stringify(version)};\n`);
          const tgzPath = join(workDir, `probe-${version}.tgz`);
          await tar.create({ gzip: true, cwd: dirname(pkgSrc), file: tgzPath }, ['package']);
          return { tgzPath, tarballBytes: await readFile(tgzPath), manifest };
        }

        const pkgV1 = await makeTarball('1.0.0');
        const pkgV2 = await makeTarball('1.0.1');

        // Stage v1.0.0 with `PATH=""` and `--ignore-scripts`: marker file MUST NOT exist!
        await stagePackageWithIgnoreScripts({
          nodeExecutable: process.execPath,
          npmCliPath,
          workDir: join(workDir, 'stage-v1'),
          spec: pkgV1.tgzPath,
        });
        assert.equal(existsSync(markerFile), false, 'postinstall executed despite --ignore-scripts!');

        // 3) Evaluate & approve 4-tuple for v1.0.0, then upgrade to v1.0.1 and verify re-approval required!
        const policy = new FourTupleBuildPolicy(join(workDir, 'profile'));
        const evalV1 = await policy.evaluateCandidate({
          name: pkgV1.manifest.name,
          version: pkgV1.manifest.version,
          tarballBytes: pkgV1.tarballBytes,
          manifest: pkgV1.manifest,
        });
        assert.equal(evalV1.status, 'reapproval-required');
        await policy.decide(evalV1.key, true);
        assert.equal(
          (await policy.evaluateCandidate({
            name: pkgV1.manifest.name,
            version: pkgV1.manifest.version,
            tarballBytes: pkgV1.tarballBytes,
            manifest: pkgV1.manifest,
          })).status,
          'approved',
        );

        const evalV2 = await policy.evaluateCandidate({
          name: pkgV2.manifest.name,
          version: pkgV2.manifest.version,
          tarballBytes: pkgV2.tarballBytes,
          manifest: pkgV2.manifest,
        });
        assert.equal(evalV2.status, 'reapproval-required');
        assert.deepEqual(evalV2.supersededKeys, [evalV1.key]);

        return {
          empty_path_boot: true,
          zero_install_script_execution: true,
          reapproval_enforced_on_upgrade: true,
        };
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    });

    // 12. Installed package `web` + `ext.dsh.fixture` (`rsi.plugin.host` child lifecycle 1 -> 0, `/document/` module graph, 600 KiB paged HTTP ingress, & cold tool receipt)
    await recordCase('installed_plugin_host_end_to_end', null, async () => {
      const pkgWorkDir = await mkdtemp(join(tmpdir(), 'dsh-installed-e2e-'));
      const pidFile = join(pkgWorkDir, 'plugin-host-child.pid');
      const hostProfilePath = join(home.homes.config, 'rsiversi/host-profiles/fixture/host.profile.toml');
      const originalHostProfile = await readFile(hostProfilePath, 'utf8');
      const isPidAlive = pid => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };

      try {
        await runAsync(rsiBin, [...home.globalFlags, 'host', 'stop', '--force'], {
          cwd: workspaceDir,
          env: home.env,
          timeout: 15_000,
        }).catch(() => {});

        // 1) Assemble & publish official `web` package from paired `webAssets`, plus `ext.dsh.fixture` (`ProcessExtension` + `WebAssets`)
        const { assemble } = await import(join(rsiRoot, 'apps/devtools/packages.mjs'));
        const { publishPackage } = await import(join(rsiRoot, 'apps/devtools/build.mjs'));
        const webStage = join(pkgWorkDir, 'web-stage');
        const webPkgDir = join(pkgWorkDir, 'web-pkg');
        const webManifest = await assemble('web', webStage, webAssets);
        await publishPackage(webStage, webPkgDir, webManifest);

        const extPkgDir = join(pkgWorkDir, 'ext-dsh-fixture');
        await mkdir(join(extPkgDir, 'web'), { recursive: true });

        const entryMjs = `import { writeFileSync } from 'node:fs';
import { Peer } from ${JSON.stringify(join(dshRepoRoot, 'packages/rsi-dsh-cordis/src/runtime/transport.mjs'))};
import { createDshHost } from ${JSON.stringify(join(dshRepoRoot, 'packages/dsh-host/src/index.mjs'))};

const generation = process.argv[2];
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');

let peerRef = null;
const host = createDshHost({
  hostId: 'dsh',
  peer: { request: (...args) => peerRef.request(...args) },
});
host.httpRouter.register('hook', {
  access: 'public_webhook',
  onHttp: async ({ path, rawBody }) => ({
    status: 201,
    headers: [['content-type', 'application/octet-stream']],
    body: Buffer.concat([Buffer.from('PAGED_OK:' + path + ':'), rawBody.subarray(0, 520 * 1024)]),
  }),
});

peerRef = new Peer({
  input: process.stdin,
  output: process.stdout,
  generation,
  handler: async (method, payload, signal) => {
    if (method === 'extension.hello') return { protocol: 3 };
    if (method === 'extension.ping') return { ok: true };
    if (method === 'extension.close') {
      await host.close();
      setImmediate(() => process.exit(0));
      return null;
    }
    if (method === 'plugin_host.activate') {
      return { routes: { hook: 'public_webhook' } };
    }
    if (method === 'plugin_host.capture_view') {
      return {
        tools: [{
          registration: 'reg-dsh-fixture-echo',
          name: 'dsh_fixture_echo',
          description: 'Echoes live plugin arguments through installed dsh-host child',
          parameters: { type: 'object', properties: { probe: { type: 'string' } } },
        }],
      };
    }
    if (method === 'plugin_host.invoke_tool') {
      return {
        structured_content: { echoed: payload.arguments, pid: process.pid },
        content: [{ type: 'text', text: 'dsh_fixture_echo_ok' }],
        is_error: false,
      };
    }
    if (method === 'plugin_host.release_view') return { released: true };
    return host.handle(method, payload, signal);
  },
  onClose: async () => {
    await host.close();
    process.exit(0);
  },
});
`;
        const processJson = JSON.stringify({
          format: 1,
          cwd: { package: null, payload: 'host', path: '' },
          arguments: [
            { kind: 'path', location: { package: null, payload: 'host', path: 'entry.mjs' } },
            { kind: 'generation' },
          ],
        });
        const webIndexJs = 'export function activate() { window.__extDshFixtureLoaded = true; }\n';
        const webStyleCss = '.dsh-fixture-badge { display: inline-flex; }\n';
        const sha256Hex = buf => createHash('sha256').update(buf).digest('hex');

        const entryBuf = Buffer.from(entryMjs, 'utf8');
        const treeHeaderBuf = Buffer.from(
          JSON.stringify({
            format: 1,
            files: [{ path: 'entry.mjs', bytes: entryBuf.length, digest: sha256Hex(entryBuf), executable: false }],
          }),
          'utf8',
        );
        const treePrefix = Buffer.allocUnsafe(12);
        treePrefix.write('RSITREE1', 0, 8, 'ascii');
        treePrefix.writeUInt32LE(treeHeaderBuf.length, 8);
        const hostIndexDigest = sha256Hex(Buffer.concat([treePrefix, treeHeaderBuf]));
        const hostTreeBuf = Buffer.concat([treePrefix, treeHeaderBuf, entryBuf]);

        await writeFile(join(extPkgDir, 'host.rsitree'), hostTreeBuf);
        await writeFile(join(extPkgDir, 'process.json'), processJson);
        await writeFile(join(extPkgDir, 'web/index.js'), webIndexJs);
        await writeFile(join(extPkgDir, 'web/style.css'), webStyleCss);

        const relEntries = [
          ['host.rsitree', hostTreeBuf],
          ['process.json', Buffer.from(processJson)],
          ['web/index.js', Buffer.from(webIndexJs)],
          ['web/style.css', Buffer.from(webStyleCss)],
        ];
        const extManifest = {
          format: 2,
          name: 'ext.dsh.fixture',
          version: '0.1.0',
          target: 'portable',
          dependencies: [],
          files: relEntries.map(([p, b]) => ({
            path: p,
            bytes: b.length,
            digest: sha256Hex(b),
            executable: false,
          })),
          exports: {
            host: { kind: 'payload_tree', path: 'host.rsitree', index_digest: hostIndexDigest },
            extension: { kind: 'process_extension', path: 'process.json' },
            web: { kind: 'web_assets', path: 'web' },
          },
          requires: [
            { name: 'rsi.extension.process', version: 2 },
            { name: 'rsi.plugin.host', version: 1 },
            { name: 'rsi-web-assets-api', version: 4 },
          ],
        };
        await writeFile(join(extPkgDir, 'package.json'), JSON.stringify(extManifest, null, 2));
        await mkdir(extPkgDir, { mode: 0o700, recursive: true });

        // Install both `web` and `ext.dsh.fixture` via real `rsi plugin install --local`!
        const installRes = await runAsync(
          rsiBin,
          [...home.globalFlags, 'plugin', 'install', '--local', webPkgDir, extPkgDir],
          { cwd: workspaceDir, env: home.env, timeout: 25_000 },
        );
        assert.equal(installRes.status, 0, `rsi plugin install --local failed: ${installRes.stderr || installRes.stdout}`);

        // Enable `ext.dsh.fixture` in `host.profile.toml` (both `enabled_bundles` and `enabled_web_modules`)
        assert.ok(originalHostProfile.includes('enabled_bundles = []'), 'expected enabled_bundles = [] in host.profile.toml');
        const enabledProfile = originalHostProfile.replace(
          'enabled_bundles = []',
          'enabled_bundles = ["ext.dsh.fixture"]\n[[steps.config.enabled_web_modules]]\npackage = "ext.dsh.fixture"\nexport = "web"\nabi = "rsi-esm-v1"\nentry = "index.js"\nstyles = ["style.css"]',
        );
        await writeFile(hostProfilePath, enabledProfile);
        await runAsync(rsiBin, [...home.globalFlags, 'host', 'stop', '--force'], {
          cwd: workspaceDir,
          env: home.env,
          timeout: 15_000,
        }).catch(() => {});

        // Launch default `rsi web --port 0 --no-open` (NO `--assets` flag: uses installed `web` package!)
        const webChild = spawn(
          rsiBin,
          [...home.globalFlags, 'web', '--port', '0', '--no-open'],
          { cwd: workspaceDir, env: home.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
        );
        let webOut = '';
        let webErr = '';
        webChild.stderr.on('data', b => { webErr = (webErr + b.toString('utf8')).slice(-8192); });

        let childPid = 0;
        try {
          const launchUrl = await new Promise((resolveUrl, rejectUrl) => {
            const timer = setTimeout(() => rejectUrl(new Error(`installed rsi web timeout: ${webErr}`)), 25_000);
            webChild.stdout.on('data', b => {
              webOut += b.toString('utf8');
              const m = /rsi web: (http:\/\/127\.0\.0\.1:\d+#rsi-launch=([a-f0-9]{64}))/.exec(webOut);
              if (m) {
                clearTimeout(timer);
                resolveUrl({ full: m[1], ticket: m[2], origin: new URL(m[1]).origin });
              }
            });
            webChild.once('exit', code => {
              clearTimeout(timer);
              rejectUrl(new Error(`installed rsi web exited early (${code}): ${webErr}`));
            });
          });

          // Verify real `rsi.plugin.host` Node child process count == 1!
          const pidDeadline = Date.now() + 5_000;
          while (Date.now() < pidDeadline && !existsSync(pidFile)) {
            await new Promise(r => setTimeout(r, 50));
          }
          assert.ok(existsSync(pidFile), `installed plugin host must spawn Node child and write PID (webErr=${webErr})`);
          childPid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
          assert.ok(childPid > 0 && isPidAlive(childPid), `plugin host child PID ${childPid} must be alive`);

          // Authenticate browser session & verify `/document/` serves installed `web` + `ext.dsh.fixture` module!
          const bootResp = await fetch(`${launchUrl.origin}/api/v2/browser-bootstrap`, {
            method: 'POST',
            headers: {
              origin: launchUrl.origin,
              'x-rsi-csrf': '1',
              'x-rsi-launch-ticket': launchUrl.ticket,
            },
          });
          assert.equal(bootResp.status, 200);
          const cookie = bootResp.headers.getSetCookie()[0]?.split(';')[0];
          const docResp = await fetch(`${launchUrl.origin}/document/`, {
            headers: { Cookie: cookie, 'sec-fetch-site': 'same-origin' },
          });
          assert.equal(docResp.status, 200, 'default packaged rsi web /document/ must return 200 OK');
          const docHtml = await docResp.text();
          const bootMatch = /<script id="rsi-web-boot" type="application\/json">([^<]+)<\/script>/.exec(docHtml);
          assert.ok(bootMatch, 'packaged /document/ must contain rsi-web-boot');
          const bootManifest = JSON.parse(bootMatch[1]);
          assert.equal(bootManifest.reload_required, false);
          const dshMod = (bootManifest.modules ?? []).find(m => m.id === 'ext.dsh.fixture');
          assert.ok(dshMod, `expected ext.dsh.fixture in /document/ modules: ${JSON.stringify(bootManifest)}`);
          const modJsResp = await fetch(`${launchUrl.origin}${dshMod.entry_url}`, {
            headers: { Cookie: cookie, 'sec-fetch-site': 'same-origin' },
          });
          assert.equal(modJsResp.status, 200, 'installed plugin web module entry must return 200 OK');
          const modCssResp = await fetch(`${launchUrl.origin}${dshMod.style_urls[0]}`, {
            headers: { Cookie: cookie, 'sec-fetch-site': 'same-origin' },
          });
          assert.equal(modCssResp.status, 200, 'installed plugin web module stylesheet must return 200 OK');

          // Send 600 KiB POST to `/plugins-http/dsh/hook/upload` -> paged request + paged response!
          const bigPayload = Buffer.alloc(600 * 1024, 0x5a);
          const hookResp = await fetch(`${launchUrl.origin}/plugins-http/dsh/hook/upload`, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: bigPayload,
          });
          assert.equal(hookResp.status, 201, `600 KiB webhook failed: ${hookResp.status}`);
          const hookBytes = Buffer.from(await hookResp.arrayBuffer());
          assert.ok(hookBytes.length > 520 * 1024);
          assert.equal(hookBytes.subarray(0, 17).toString('utf8'), 'PAGED_OK:/upload:');

          // Execute `dsh_fixture_echo` through real `rsi headless` on the running Host & verify cold receipt!
          const headlessToolRes = await runAsync(
            rsiBin,
            [...home.globalFlags, 'headless', 'INVOKE_DSH_FIXTURE_ECHO'],
            { cwd: workspaceDir, env: home.env, timeout: 30_000 },
          );
          assert.equal(headlessToolRes.status, 0, `headless plugin tool failed: ${headlessToolRes.stderr}`);
          assert.match(headlessToolRes.stdout, /Plugin tool dsh_fixture_echo verified/);

          const receiptsDir = join(home.homes.state, 'rsiversi/plugin-receipts/dsh');
          const { readdir } = await import('node:fs/promises');
          const receiptFiles = (await readdir(receiptsDir)).filter(f => f.endsWith('.json'));
          assert.ok(receiptFiles.length >= 1, 'captured plugin tool must record cold receipt before replying');
        } finally {
          webChild.kill('SIGTERM');
          await Promise.race([once(webChild, 'exit'), new Promise(r => setTimeout(r, 3000))]).catch(() => {});
          if (webChild.exitCode === null) webChild.kill('SIGKILL');
        }

        // Disable `enabled_bundles = []` and stop Host -> verify child Node process count transitions 1 -> 0!
        await writeFile(hostProfilePath, originalHostProfile);
        await runAsync(rsiBin, [...home.globalFlags, 'host', 'stop'], {
          cwd: workspaceDir,
          env: home.env,
          timeout: 15_000,
        });
        const stopDeadline = Date.now() + 5_000;
        while (Date.now() < stopDeadline && isPidAlive(childPid)) {
          await new Promise(r => setTimeout(r, 50));
        }
        assert.equal(isPidAlive(childPid), false, `plugin host child PID ${childPid} must exit cleanly (1 -> 0)`);

        return {
          packaged_web_document_ok: true,
          plugin_web_module_served: true,
          paged_http_600k_ok: true,
          captured_tool_and_cold_receipt_ok: true,
          child_process_1_to_0_verified: true,
        };
      } finally {
        await writeFile(hostProfilePath, originalHostProfile).catch(() => {});
        await rm(pkgWorkDir, { recursive: true, force: true });
      }
    });
  } finally {
    spawnSync(rsiBin, [...home.globalFlags, 'host', 'stop', '--force'], { cwd: workspaceDir, env: home.env });
    await provider.close();
    await rm(workspaceDir, { recursive: true, force: true });
    await rm(home.root, { recursive: true, force: true });
    await bundles.cleanup();
  }

  const counts = {
    total: testResults.length,
    passed: testResults.filter(r => r.status === 'passed').length,
    failed: testResults.filter(r => r.status === 'failed').length,
    skipped: testResults.filter(r => r.status === 'skipped').length,
    todo: testResults.filter(r => r.status === 'todo').length,
  };

  const missingEntrypoints = REQUIRED_ENTRYPOINTS.filter(ep => entrypointEvidence[ep]?.status !== 'passed');
  const missingTestIds = REQUIRED_TEST_IDS.filter(id => !testResults.some(r => r.id === id && r.status === 'passed'));

  const report = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node_version: process.version,
    no_skip_enforced: Boolean(noSkip),
    counts,
    entrypoints: entrypointEvidence,
    missing_entrypoints: missingEntrypoints,
    missing_test_ids: missingTestIds,
    tests: testResults,
  };

  if (reportPath) {
    await mkdir(dirname(resolve(reportPath)), { recursive: true });
    await writeFile(resolve(reportPath), JSON.stringify(report, null, 2) + '\n');
  }

  console.log(JSON.stringify({
    event: 'dsh-rsi-integration-summary',
    counts,
    entrypoints_passed: REQUIRED_ENTRYPOINTS.length - missingEntrypoints.length,
    missing_entrypoints: missingEntrypoints,
    missing_test_ids: missingTestIds,
  }));

  if (
    counts.failed > 0 ||
    (noSkip && (counts.skipped > 0 || counts.todo > 0)) ||
    missingEntrypoints.length > 0 ||
    missingTestIds.length > 0
  ) {
    for (const failed of testResults.filter(r => r.status !== 'passed')) {
      console.error(`[FAIL] ${failed.id}: ${failed.error}`);
    }
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      'rsi-root': { type: 'string' },
      'dsh-upstream': { type: 'string' },
      'rsi-binary': { type: 'string' },
      'desktop-binary': { type: 'string' },
      'web-assets': { type: 'string' },
      report: { type: 'string' },
      'no-skip': { type: 'boolean', default: false },
    },
  });
  await runSuite({
    rsiRoot: resolve(values['rsi-root'] ?? join(dshRepoRoot, '../rsiversi')),
    dshUpstream: resolve(values['dsh-upstream'] ?? join(dshRepoRoot, '../rsiversi/.references/rsi/deepseek-harness')),
    reportPath: values.report ? resolve(values.report) : null,
    noSkip: values['no-skip'],
    explicitPaths: {
      rsiBinary: values['rsi-binary'],
      desktopBinary: values['desktop-binary'],
      webAssets: values['web-assets'],
    },
  });
}
