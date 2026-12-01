import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DSH_PLUGIN_PRODUCER,
  FourTupleBuildPolicy,
  UnauthorizedPrincipalError,
  collectDshWebModules,
  createDshHost,
  sendSegmentedDeepSeekRequest,
  verifyWebhookSignature,
} from '../src/index.mjs';

test('principal handles enforce owner config fences, background non-Local isolation, and <50ms reader revocation', async () => {
  const calls = [];
  const host = createDshHost({
    request: async (method, payload) => {
      calls.push({ method, payload });
      return { ok: true };
    },
  });

  const ownerHandle = host.createRequestHandle({ origin: 'device', deviceId: 'dev-owner', isOwner: true });
  await ownerHandle.invoke({ operation: 'providers/save', protocol: 'rsi.configuration.api', shape: 'mutation' }, { id: 'deepseek' });
  assert.equal(calls.length, 1);

  const nonOwnerHandle = host.createRequestHandle({ origin: 'device', deviceId: 'dev-guest', isOwner: false });
  await assert.rejects(
    nonOwnerHandle.invoke({ operation: 'providers/save', protocol: 'rsi.configuration.api', shape: 'mutation' }, { id: 'deepseek' }),
    UnauthorizedPrincipalError,
  );
  // Shared session mutation is permitted for authenticated non-owner device.
  await nonOwnerHandle.invoke({ operation: 'session/submit', protocol: 'rsi.session.api', shape: 'mutation' }, { session_id: 's1' });
  assert.equal(calls.length, 2);

  // Background handle cannot mutate configuration or credentials.
  await assert.rejects(
    host.backgroundHandle.invoke({ operation: 'provider-credentials/put', shape: 'mutation' }, {}),
    UnauthorizedPrincipalError,
  );

  // ScopedReaderHandle restricts to allowlisted sessions and revokes active streams within <50ms.
  const reader = host.createReaderHandle({ readerId: 'reader-1', allowedSessions: ['sess-allowed'] });
  await reader.invoke({ operation: 'session/surface-observe', shape: 'query' }, { session_id: 'sess-allowed' });
  await assert.rejects(
    reader.invoke({ operation: 'session/surface-observe', shape: 'query' }, { session_id: 'sess-other' }),
    UnauthorizedPrincipalError,
  );
  await assert.rejects(
    reader.invoke({ operation: 'session/submit', shape: 'mutation' }, { session_id: 'sess-allowed' }),
    UnauthorizedPrincipalError,
  );

  async function* slowStream() {
    yield { seq: 1 };
    await new Promise(resolve => {
      const t = setTimeout(resolve, 5000);
      t.unref();
    });
    yield { seq: 2 };
  }
  const iter = reader.subscribe({ operation: 'session/surface-observe', shape: 'subscription' }, slowStream());
  assert.deepEqual((await iter.next()).value, { seq: 1 });
  const nextPromise = iter.next();
  const started = performance.now();
  reader.revoke();
  await assert.rejects(nextPromise, UnauthorizedPrincipalError);
  assert.ok(performance.now() - started < 50, 'revocation must settle within 50ms');
  await host.close();
});

test('DshRecordRouter splits message feedback to native change-message-feedback and plugin records to rsiversi.dsh', async () => {
  const dispatched = [];
  const host = createDshHost({
    request: async (_method, payload) => {
      dispatched.push(payload);
      return { revision: dispatched.length };
    },
  });

  await host.backgroundRecords.dispatch('sess-1', 'feedback/message-put', {
    targetEventSeq: 4,
    rating: 'up',
    comment: 'clean port',
  });
  await host.backgroundRecords.dispatch('sess-1', 'feedback/message-delete', {
    targetEventSeq: 4,
  });
  await host.backgroundRecords.dispatch('sess-1', 'action-cards/decision', {
    cardId: 'card-9',
    choice: 'approve',
  });
  await host.backgroundRecords.dispatch('sess-1', 'feedback/record', {
    text: '/feedback love the speed',
  });

  assert.equal(dispatched.length, 4);
  assert.equal(dispatched[0].operation, 'session/change-message-feedback');
  assert.equal(dispatched[0].payload.input.value.rating, 'positive');
  assert.equal(dispatched[1].operation, 'session/change-message-feedback');
  assert.equal(dispatched[1].payload.input.value, null);
  assert.equal(dispatched[2].operation, 'session/append-plugin-records');
  assert.equal(dispatched[2].payload.input.producer, DSH_PLUGIN_PRODUCER);
  assert.equal(dispatched[2].payload.input.records[0].kind, 'action-cards/decision');
  assert.equal(dispatched[3].operation, 'session/append-plugin-records');
  assert.equal(dispatched[3].payload.input.records[0].kind, 'feedback/record');
  await host.close();
});

test('DeepSeek fields accept on HTTP 2xx before SSE ends for Chat & Responses, and abandon on 4xx/cancel', async t => {
  const logEvents = [{ seq: 0, kind: 'user' }, { seq: 1, kind: 'assistant' }];
  const host = createDshHost({
    packagesProvider: () => [{ name: '@example/dsh-demo', version: '1.0.0' }],
    sessionLogProvider: async () => logEvents,
    sessionLogEnabled: true,
  });
  const peer = {
    request: (method, payload, opts) => host.handle(method, payload, opts?.signal),
  };

  let sseStartedAfterAccept = false;
  let acceptObserved = false;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const parsed = JSON.parse(raw);
      assert.ok(Array.isArray(parsed.dsh_packages));
      if (req.url === '/v1/fail') {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'rate_limited' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      setTimeout(() => {
        sseStartedAfterAccept = acceptObserved;
        res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
        res.end('data: [DONE]\n\n');
      }, 25);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); host.close(); });
  const port = server.address().port;

  // 1. HTTP 429 must abandon without advancing session log cursor.
  const failed = await sendSegmentedDeepSeekRequest({
    endpointUrl: `http://127.0.0.1:${port}/v1/fail`,
    origin: { sessionId: 's-1', activeSession: true },
    baseBodyObject: { model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] },
    peer,
  });
  assert.equal(failed.status, 429);
  assert.equal(failed.accepted, false);
  assert.equal(host.fields.acceptedCursor('s-1'), 0);

  // 2. Chat Completions HTTP 200 triggers accept BEFORE SSE stream finishes.
  const chatOk = await sendSegmentedDeepSeekRequest({
    endpointUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
    origin: { sessionId: 's-1', activeSession: true },
    baseBodyObject: { model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] },
    peer,
    onAcceptedBeforeSse: () => { acceptObserved = true; },
  });
  assert.equal(chatOk.status, 200);
  assert.equal(chatOk.accepted, true);
  assert.equal(sseStartedAfterAccept, true);
  assert.equal(host.fields.acceptedCursor('s-1'), 2);

  // 3. Responses API HTTP 200 advances cursor for newly appended event.
  logEvents.push({ seq: 2, kind: 'tool' });
  const respOk = await sendSegmentedDeepSeekRequest({
    endpointUrl: `http://127.0.0.1:${port}/v1/responses`,
    origin: { sessionId: 's-1', activeSession: true },
    baseBodyObject: { model: 'deepseek-reasoner', input: [{ role: 'user', content: 'next' }] },
    peer,
  });
  assert.equal(respOk.status, 200);
  assert.equal(host.fields.acceptedCursor('s-1'), 3);
});

test('PublicWebhook enforces zero-Cookie boundary + HMAC verification, and 4-tuple allowBuilds invalidates on version bump', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const host = createDshHost({ profileDir: dir });
  const secret = 'whsec_test_secret';
  host.httpRouter.register('github-hook', {
    access: 'public_webhook',
    onHttp: async ({ headers, rawBody, isOwner }) => {
      assert.equal(isOwner, false);
      assert.equal(headers.has('cookie'), false);
      const valid = verifyWebhookSignature(secret, rawBody, headers.get('x-hub-signature-256'));
      return valid ? { status: 200, json: { verified: true } } : { status: 401, json: { verified: false } };
    },
  });
  host.httpRouter.register('inspector', {
    access: 'owner_only',
    onWsFrame: async ({ text }) => `echo:${text}`,
  });

  const body = Buffer.from('{"action":"opened"}');
  const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

  // Cookie header reaching PublicWebhook is rejected immediately.
  await assert.rejects(
    host.handle('plugin_host.http_request', {
      plugin: 'github-hook',
      method: 'POST',
      path: '/events',
      headers: [['cookie', 'rsi_session=secret'], ['x-hub-signature-256', sig]],
      body_base64: body.toString('base64'),
    }),
    /Cookie header/,
  );

  // Stripped Cookie + valid signature succeeds.
  const okResp = await host.handle('plugin_host.http_request', {
    plugin: 'github-hook',
    method: 'POST',
    path: '/events',
    headers: [['x-hub-signature-256', sig]],
    body_base64: body.toString('base64'),
  });
  assert.equal(okResp.status, 200);

  // WS frame echo works and drains cleanly.
  const wsResp = await host.handle('plugin_host.ws_frame', {
    plugin: 'inspector',
    path: '/live',
    text: 'ping',
  });
  assert.equal(wsResp.reply_text, 'echo:ping');

  // 4-tuple build policy: approving v1.0.0 does NOT approve v1.0.1!
  const policy = new FourTupleBuildPolicy(dir);
  const v1 = await policy.evaluateCandidate({
    name: '@demo/native-addon',
    version: '1.0.0',
    tarballBytes: Buffer.from('tarball-v1.0.0'),
    manifest: { name: '@demo/native-addon', version: '1.0.0', scripts: { postinstall: 'node build.js' } },
  });
  assert.equal(v1.status, 'reapproval-required');
  await policy.decide(v1.key, true);
  assert.equal((await policy.evaluateCandidate({
    name: '@demo/native-addon',
    version: '1.0.0',
    tarballBytes: Buffer.from('tarball-v1.0.0'),
    manifest: { name: '@demo/native-addon', version: '1.0.0', scripts: { postinstall: 'node build.js' } },
  })).status, 'approved');

  const v2 = await policy.evaluateCandidate({
    name: '@demo/native-addon',
    version: '1.0.1',
    tarballBytes: Buffer.from('tarball-v1.0.1'),
    manifest: { name: '@demo/native-addon', version: '1.0.1', scripts: { postinstall: 'node build.js' } },
  });
  assert.equal(v2.status, 'reapproval-required');
  assert.deepEqual(v2.supersededKeys, [v1.key]);

  // WebModuleGraph descriptor collection (`abi: "rsi-cjs-v1"`).
  const pluginDir = join(dir, 'demo-ui-plugin');
  await mkdir(join(pluginDir, 'dist'), { recursive: true });
  await writeFile(join(pluginDir, 'dist/client.js'), 'window.__ModuleLoader__.load({id:"@demo/ui",factory:()=>({})});');
  await writeFile(join(pluginDir, 'package.json'), JSON.stringify({
    name: '@demo/ui',
    version: '0.1.0',
    exports: { './client': './dist/client.js' },
    dsh: { client: { inject: ['slots'] } },
  }));
  const modules = await collectDshWebModules([pluginDir]);
  assert.equal(modules.length, 1);
  assert.equal(modules[0].abi, 'rsi-cjs-v1');
  assert.match(modules[0].integrity, /^sha256-/);
  await host.close();
});

test('DshHttpRouter transfers >128 KiB request and response bodies via plugin.body.read fragments', async () => {
  const bigRequest = Buffer.alloc(600 * 1024, 0x41);
  const host = createDshHost({
    peer: {
      request: async (method, payload) => {
        assert.equal(method, 'plugin.body.read');
        assert.equal(payload.token, 'rust-staged-1');
        const end = Math.min(payload.offset + 512 * 1024, bigRequest.length);
        return {
          offset: payload.offset,
          data: bigRequest.subarray(payload.offset, end).toString('base64'),
        };
      },
    },
  });
  host.httpRouter.register('blob', {
    access: 'authenticated_device',
    onHttp: async ({ rawBody }) => {
      assert.equal(rawBody.length, 600 * 1024);
      return {
        status: 201,
        headers: [['content-type', 'application/octet-stream']],
        body: Buffer.concat([Buffer.from('OK:'), rawBody]),
      };
    },
  });

  const reply = await host.handle('plugin_host.http_request', {
    plugin: 'blob',
    method: 'POST',
    path: '/put',
    headers: [],
    is_owner: true,
    body_paged: { token: 'rust-staged-1', bytes: bigRequest.length },
  });
  assert.equal(reply.status, 201);
  assert.ok(reply.body_paged?.token);
  assert.equal(reply.body_paged.bytes, 3 + 600 * 1024);

  const chunks = [];
  let cursor = 0;
  while (cursor < reply.body_paged.bytes) {
    const frag = await host.handle('plugin.body.read', {
      token: reply.body_paged.token,
      offset: cursor,
    });
    const decoded = Buffer.from(frag.data, 'base64');
    chunks.push(decoded);
    cursor += decoded.length;
  }
  const fullReply = Buffer.concat(chunks);
  assert.equal(fullReply.length, 3 + 600 * 1024);
  assert.equal(fullReply.subarray(0, 3).toString('utf8'), 'OK:');
  await assert.rejects(
    host.handle('plugin.body.read', { token: reply.body_paged.token, offset: 0 }),
    /Unknown or exhausted plugin body token/,
  );
  await host.close();
});
