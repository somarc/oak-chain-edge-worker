import test from 'node:test';
import assert from 'node:assert/strict';

// Proxy mode against a stubbed fetch: no network, no running validator or edge worker.
process.env.OPS_MOCK_MODE = 'proxy';
process.env.OPS_UPSTREAM_BASE = 'http://upstream.test';
process.env.OPS_UPSTREAM_AUTH_TOKEN = 'validator-token';
process.env.OPS_CHAIN_MODE = 'sepolia';
delete process.env.OPS_API_AUTH_TOKEN;
delete process.env.OAK_OPS_API_AUTH_TOKEN;
delete process.env.OPS_RUNTIME_AUTH_TOKEN;
delete process.env.OAK_OPS_RUNTIME_AUTH_TOKEN;

const calls = [];
let proposalStatus = null;
let queueData = {};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  calls.push({ url, headers: init.headers || {} });
  const p = url.pathname;
  if (p === '/v1/events/stream') return new Promise(() => {});
  if (p === '/v1/events/recent') return json({ contractVersion: 'events.recent.v1', events: [] });
  if (p === '/v1/consensus/leader') return json({ contractVersion: 'consensus.leader.v1', currentLeader: 'http://upstream.test' });
  if (p === '/v1/consensus/status') return json({ contractVersion: 'consensus.status.v1', currentLeader: 'http://upstream.test' });
  if (p === '/v1/ops/snapshots/queue') return json({ contractVersion: 'ops.v1', data: queueData });
  if (['/v1/ops/snapshots/health', '/v1/ops/snapshots/cluster', '/v1/ops/snapshots/replication'].includes(p)) {
    return json({ contractVersion: 'ops.v1', data: {} });
  }
  if (p === '/v1/ops/snapshots/runtime') return json({ contractVersion: 'ops.runtime.v1', data: {} });
  if (p === '/v1/ops/snapshots/storage') return json({ contractVersion: 'ops.storage.v1', data: {} });
  if (p === '/v1/blockchain/config') return json({ contractVersion: 'blockchain.config.v1' });
  if (p.startsWith('/v1/explorer/wallets/')) {
    return json({ contractVersion: 'explorer.v1', walletPath: '/oak-chain/ab/cd/ef/0xabc', authority: { scope: 'local' } });
  }
  if (/^\/v1\/proposals\/[^/]+\/status$/.test(p)) {
    return proposalStatus ? json(proposalStatus) : json({ error: 'Proposal not found' }, 404);
  }
  return json({ error: 'not found' }, 404);
};

const { handleWebRequest } = await import('../src/ops-api-worker.mjs');

async function get(path) {
  // No OPS_API_AUTH_TOKEN: the proxy takes the validator token inbound too.
  const response = await handleWebRequest(new Request(`https://worker.example${path}`, {
    headers: { authorization: 'Bearer validator-token' },
  }));
  return { status: response.status, body: await response.json() };
}

function callsTo(pathname) {
  return calls.filter((call) => call.url.pathname === pathname);
}

test('proposal detail reads /v1/proposals/{id}/status and keeps the explorer.v1 envelope', async () => {
  calls.length = 0;
  proposalStatus = {
    proposalId: 'p-1',
    state: 'PENDING',
    ethereumTxHash: null,
    timeoutTimestamp: 1,
    confirmedBlock: -1,
    rejectionReason: null,
    durabilityState: 'UNKNOWN',
    durabilityTimestamp: 0,
    durabilityError: null,
    durableHead: null,
  };
  const { status, body } = await get('/ops/v1/explorer/proposals/p-1');
  assert.equal(status, 200);
  assert.equal(callsTo('/v1/proposals/p-1/status').length, 1);
  assert.equal(calls.some((call) => call.url.pathname.startsWith('/v1/explorer/proposals/')), false);
  assert.equal(body.data.contractVersion, 'explorer.v1');
  assert.equal(typeof body.data.generatedAtMs, 'number');
  assert.equal(body.data.proposalId, 'p-1');
  assert.equal(body.data.state, 'PENDING');
  assert.equal(body.data.confirmedBlock, null);

  proposalStatus = { proposalId: 'p-2', state: 'PROCESSED', answeredFrom: 'replicated-state' };
  const applied = await get('/ops/v1/explorer/proposals/p-2');
  assert.equal(applied.body.data.contractVersion, 'explorer.v1');
  assert.equal(applied.body.data.answeredFrom, 'replicated-state');

  proposalStatus = null;
  const missing = await get('/ops/v1/explorer/proposals/p-3');
  assert.equal(missing.status, 502);
});

test('queue pressure reads the structured backpressure fields and ignores the old string', async () => {
  queueData = {
    pendingCount: 4,
    backpressurePendingCount: 7,
    backpressureMaxPending: 10000,
    backpressureActive: true,
    backpressureSentCount: 120,
    backpressureAckedCount: 113,
    backpressureStats: 'BackpressureManager[sent=999, acked=999, pending=999, max=999, active=false]',
    pendingEpochStats: 'Pending Proposals: 999, Pending Epochs: 9, Total Queued: 999',
    totalProposals: 50,
  };
  const { status, body } = await get('/ops/v1/proposals');
  assert.equal(status, 200);
  assert.deepEqual(body.data.queuePressure, {
    pending: 4,
    queuePending: 4,
    mempool: 0,
    backpressurePending: 7,
    backpressureMax: 10000,
    backpressureActive: true,
    backpressureSent: 120,
    backpressureAcked: 113,
  });
  assert.equal(body.data.epochs.pendingEpochs, 0);
  assert.equal(body.data.epochs.totalQueued, 50);
});

test('every upstream request, snapshots included, carries OPS_UPSTREAM_AUTH_TOKEN', async () => {
  calls.length = 0;
  await get('/ops/v1/health');
  await get('/ops/v1/header');
  for (const snapshot of ['health', 'runtime', 'storage']) {
    assert.ok(callsTo(`/v1/ops/snapshots/${snapshot}`).length > 0, `${snapshot} snapshot was requested`);
  }
  for (const call of calls) {
    assert.equal(call.headers.authorization, 'Bearer validator-token', call.url.pathname);
  }
});

test('explorer invalidation stream uses /v1/events/stream?format=ops with the token', async () => {
  calls.length = 0;
  const { status } = await get('/ops/v1/explorer/wallets/0xabc');
  assert.equal(status, 200);
  const stream = callsTo('/v1/events/stream');
  assert.equal(stream.length, 1);
  assert.equal(stream[0].url.searchParams.get('format'), 'ops');
  assert.equal(stream[0].headers.authorization, 'Bearer validator-token');
  assert.equal(stream[0].headers.accept, 'text/event-stream');
  assert.equal(callsTo('/v1/ops/events/stream').length, 0);
});
