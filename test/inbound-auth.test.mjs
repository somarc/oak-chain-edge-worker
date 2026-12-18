import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Inbound auth of /ops/v1/*. Each case imports its own copy of the worker (the env is read at import), over a
// stubbed fetch: no network, no validator, no running proxy.
const WORKER = new URL('../src/ops-api-worker.mjs', import.meta.url);
const TOKEN_VARS = [
  'OPS_API_AUTH_TOKEN', 'OAK_OPS_API_AUTH_TOKEN', 'OPS_RUNTIME_AUTH_TOKEN', 'OAK_OPS_RUNTIME_AUTH_TOKEN',
  'OPS_UPSTREAM_AUTH_TOKEN', 'OAK_OPS_UPSTREAM_AUTH_TOKEN',
];

const upstreamCalls = [];
globalThis.fetch = async (input) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  upstreamCalls.push(url);
  if (url.pathname === '/v1/config') {
    return new Response(JSON.stringify({ contractVersion: 'config.v1', data: { ok: true } }), { status: 200 });
  }
  return new Response('{}', { status: 404 });
};

let copy = 0;
async function loadWorker(env) {
  TOKEN_VARS.forEach((name) => delete process.env[name]);
  process.env.OPS_UPSTREAM_BASE = 'http://upstream.test';
  process.env.OPS_CHAIN_MODE = 'mock';
  Object.assign(process.env, env);
  copy += 1;
  return import(`${WORKER.href}?case=${copy}`);
}

async function request(worker, path, authorization) {
  const headers = authorization ? { authorization } : {};
  const response = await worker.handleWebRequest(new Request(`https://proxy.example${path}`, { headers }));
  return { status: response.status, text: await response.text(), headers: response.headers };
}

const fallback = await loadWorker({ OPS_MOCK_MODE: 'proxy', OPS_UPSTREAM_AUTH_TOKEN: 'validator-token' });

test('proxy without a token on the request: 401', async () => {
  const { status, headers } = await request(fallback, '/ops/v1/config');
  assert.equal(status, 401);
  assert.equal(headers.get('www-authenticate'), 'Bearer');
});

test('proxy with a wrong token: 401, and the reply names no token', async () => {
  upstreamCalls.length = 0;
  for (const header of ['Bearer wrong-token', 'wrong-token', 'Bearer validator-toke', 'Bearer validator-token-x', 'Basic dXNlcg==']) {
    const { status, text } = await request(fallback, '/ops/v1/config', header);
    assert.equal(status, 401, header);
    assert.equal(text.includes('validator-token'), false);
  }
  assert.equal(upstreamCalls.length, 0, 'nothing reaches the validator');
});

test('proxy without OPS_API_AUTH_TOKEN accepts the validator token, Bearer or bare as the validator does', async () => {
  assert.equal((await request(fallback, '/ops/v1/config', 'Bearer validator-token')).status, 200);
  assert.equal((await request(fallback, '/ops/v1/config', 'bearer  validator-token ')).status, 200);
  assert.equal((await request(fallback, '/ops/v1/config', 'validator-token')).status, 200);
  assert.equal(fallback.inboundAuthProblem(), null);
});

test('OPS_API_AUTH_TOKEN, when set, is the inbound token instead of the validator token', async () => {
  const worker = await loadWorker({
    OPS_MOCK_MODE: 'proxy', OPS_UPSTREAM_AUTH_TOKEN: 'validator-token', OPS_API_AUTH_TOKEN: 'ops-token',
  });
  assert.equal((await request(worker, '/ops/v1/config', 'Bearer ops-token')).status, 200);
  assert.equal((await request(worker, '/ops/v1/config', 'Bearer validator-token')).status, 401);
});

test('a distinct runtime token guards /ops/v1/runtime/*: the API token there is 403', async () => {
  const worker = await loadWorker({
    OPS_MOCK_MODE: 'proxy', OPS_UPSTREAM_AUTH_TOKEN: 'validator-token', OPS_RUNTIME_AUTH_TOKEN: 'operator-token',
  });
  assert.equal((await request(worker, '/ops/v1/runtime/metrics', 'Bearer validator-token')).status, 403);
  assert.equal((await request(worker, '/ops/v1/runtime/metrics', 'Bearer nope')).status, 401);
  assert.equal((await request(worker, '/ops/v1/config', 'Bearer operator-token')).status, 200);
});

test('proxy with no token at all refuses every request with 401', async () => {
  const worker = await loadWorker({ OPS_MOCK_MODE: 'proxy' });
  upstreamCalls.length = 0;
  assert.match(worker.inboundAuthProblem(), /OPS_API_AUTH_TOKEN/);
  for (const header of [undefined, 'Bearer anything', '']) {
    assert.equal((await request(worker, '/ops/v1/config', header)).status, 401);
  }
  assert.equal(upstreamCalls.length, 0);
});

test('static mode serves fixtures without a token and never falls through to upstream', async () => {
  const worker = await loadWorker({ OPS_MOCK_MODE: 'static', OPS_UPSTREAM_AUTH_TOKEN: 'validator-token' });
  upstreamCalls.length = 0;
  assert.equal((await request(worker, '/ops/v1/overview')).status, 200);
  assert.equal((await request(worker, '/ops/v1/explorer/content/clusters/c1/unknown')).status, 404);
  assert.equal((await request(worker, '/ops/v1/nope')).status, 404);
  assert.equal(upstreamCalls.length, 0);
});

test('the Node server refuses to start in proxy mode without a token', async () => {
  const env = {
    PATH: process.env.PATH,
    OPS_MOCK_MODE: 'proxy',
    OPS_UPSTREAM_BASE: 'http://upstream.invalid',
    OPS_MOCK_HOST: '127.0.0.1',
    OPS_MOCK_PORT: '0',
  };
  const child = spawn(process.execPath, [fileURLToPath(WORKER)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  const code = await new Promise((resolve) => child.on('exit', (exitCode) => resolve(exitCode)));
  clearTimeout(timer);
  assert.equal(code, 1, output);
  assert.match(output, /not started/);
  assert.doesNotMatch(output, /listening/);
});
