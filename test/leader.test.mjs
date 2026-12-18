import test from 'node:test';
import assert from 'node:assert/strict';

// Leader derivation from per-node cluster snapshots, against a stubbed fetch: no network, no validator.
// Hosts are fake `.local` names (a private upstream, like the local proxy's 127.0.0.1:8090).
process.env.OPS_MOCK_MODE = 'proxy';
process.env.OPS_UPSTREAM_BASE = 'http://validator-0.local';
process.env.OPS_UPSTREAM_AUTH_TOKEN = 'validator-token';
process.env.OPS_CHAIN_MODE = 'mock';
delete process.env.OPS_API_AUTH_TOKEN;
delete process.env.OAK_OPS_API_AUTH_TOKEN;
delete process.env.OPS_RUNTIME_AUTH_TOKEN;
delete process.env.OAK_OPS_RUNTIME_AUTH_TOKEN;

const URLS = ['http://validator-0.local', 'http://validator-1.local', 'http://validator-2.local'];
const WALLETS = ['0x000000000000000000000000000000000000a000', '0x000000000000000000000000000000000000a001', '0x000000000000000000000000000000000000a002'];

// The `data` of /v1/ops/snapshots/cluster as AeronClusterStateView + AeronApiHandler build it: the node's own role,
// memberId/nodeId, term, its own wallet in validatorIdentity, and members[] (self first with its wallet; a peer is
// LEADER when it is this node's currentLeader). No leaderNodeId.
function snapshotOf(self, { role, leader, term = 7 }) {
  const members = [{ memberId: self, url: URLS[self], role, status: 'ACTIVE', walletAddress: WALLETS[self] }];
  URLS.forEach((url, id) => {
    if (id === self) return;
    members.push({ memberId: id, url, role: id === leader ? 'LEADER' : 'FOLLOWER', status: 'ACTIVE' });
  });
  return {
    role,
    isLeader: role === 'LEADER',
    memberId: self,
    nodeId: self,
    term,
    currentLeader: leader === null || leader === undefined ? null : URLS[leader],
    validatorIdentity: { walletAddress: WALLETS[self] },
    members,
    memberCount: members.length,
    quorum: { required: 2, current: 3, totalMembers: 3, hasQuorum: true },
    reachableCount: 3,
  };
}

function clusterWithLeader(leader, term = 7) {
  return [0, 1, 2].map((id) => ({
    base: URLS[id],
    snapshot: snapshotOf(id, { role: id === leader ? 'LEADER' : 'FOLLOWER', leader, term }),
  }));
}

const { deriveLeader, handleWebRequest } = await import('../src/ops-api-worker.mjs');

for (const leader of [0, 1, 2]) {
  test(`leader on node ${leader}: its id and its own wallet`, () => {
    const result = deriveLeader(clusterWithLeader(leader));
    assert.equal(result.status, 'ok');
    assert.equal(result.nodeId, leader);
    assert.equal(result.wallet, WALLETS[leader]);
    assert.equal(result.base, URLS[leader]);
    assert.equal(result.term, 7);
  });
}

test('no node reports LEADER and no peer names one: none, no guessed node 0', () => {
  const views = [0, 1, 2].map((id) => ({ base: URLS[id], snapshot: snapshotOf(id, { role: 'CANDIDATE', leader: null }) }));
  const result = deriveLeader(views);
  assert.equal(result.status, 'none');
  assert.equal(result.nodeId, null);
  assert.equal(result.wallet, null);
});

test('two nodes report LEADER (split brain): ambiguous with both candidates', () => {
  const views = [
    { base: URLS[0], snapshot: snapshotOf(0, { role: 'LEADER', leader: 0, term: 7 }) },
    { base: URLS[1], snapshot: snapshotOf(1, { role: 'LEADER', leader: 1, term: 8 }) },
    { base: URLS[2], snapshot: snapshotOf(2, { role: 'FOLLOWER', leader: 1, term: 8 }) },
  ];
  const result = deriveLeader(views);
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.nodeId, null);
  assert.deepEqual(result.candidates.map((c) => c.nodeId).sort(), [0, 1]);
});

test('a current follower naming another leader contradicts a single claim: ambiguous', () => {
  const views = [
    { base: URLS[0], snapshot: snapshotOf(0, { role: 'FOLLOWER', leader: 1, term: 7 }) },
    { base: URLS[1], snapshot: null },
    { base: URLS[2], snapshot: snapshotOf(2, { role: 'LEADER', leader: 2, term: 7 }) },
  ];
  const result = deriveLeader(views);
  assert.equal(result.status, 'ambiguous');
  assert.deepEqual(result.candidates.map((c) => c.nodeId).sort(), [1, 2]);
});

test('a follower still at an older term does not contradict the leader', () => {
  const views = [
    { base: URLS[0], snapshot: snapshotOf(0, { role: 'FOLLOWER', leader: 1, term: 6 }) },
    { base: URLS[1], snapshot: snapshotOf(1, { role: 'FOLLOWER', leader: 2, term: 7 }) },
    { base: URLS[2], snapshot: snapshotOf(2, { role: 'LEADER', leader: 2, term: 7 }) },
  ];
  const result = deriveLeader(views);
  assert.equal(result.status, 'ok');
  assert.equal(result.nodeId, 2);
});

test('leader not reached but followers agree: unconfirmed, id without a wallet', () => {
  const views = clusterWithLeader(1).map((view) => (view.base === URLS[1] ? { ...view, snapshot: null } : view));
  const result = deriveLeader(views);
  assert.equal(result.status, 'unconfirmed');
  assert.equal(result.nodeId, 1);
  assert.equal(result.wallet, null);
});

// --- /ops/v1/overview end to end over a stubbed fetch ---------------------------------------------------------

let cluster = clusterWithLeader(2);
const calls = [];

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

globalThis.fetch = async (input) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  calls.push(url);
  const id = URLS.indexOf(url.origin);
  if (id < 0) throw new Error(`unexpected host ${url.origin}`);
  const view = cluster[id];
  if (url.pathname === '/v1/ops/snapshots/cluster') {
    return view.snapshot ? json({ contractVersion: 'ops.v1', data: view.snapshot }) : json({ error: 'down' }, 503);
  }
  if (url.pathname === '/v1/consensus/status') {
    const role = view.snapshot ? view.snapshot.role : 'FOLLOWER';
    return json({
      contractVersion: 'consensus.status.v1',
      currentRole: role,
      isLeader: role === 'LEADER',
      currentTerm: 7,
      reachableValidators: 3,
    });
  }
  if (url.pathname === '/v1/ops/snapshots/queue') return json({ contractVersion: 'ops.v1', data: { pendingCount: id } });
  if (url.pathname === '/v1/ops/snapshots/replication') return json({ contractVersion: 'ops.v1', data: { status: 'ok' } });
  return json({ error: 'not found' }, 404);
};

async function overview() {
  const response = await handleWebRequest(new Request('https://proxy.example/ops/v1/overview', {
    headers: { authorization: 'Bearer validator-token' },
  }));
  assert.equal(response.status, 200);
  return (await response.json()).data;
}

for (const leader of [0, 1, 2]) {
  test(`overview reports node ${leader} as leader with its wallet, read from its own address`, async () => {
    cluster = clusterWithLeader(leader);
    calls.length = 0;
    const data = await overview();
    assert.equal(data.status, 'healthy');
    assert.equal(data.leader.nodeId, leader);
    assert.equal(data.leader.wallet, WALLETS[leader]);
    assert.equal(data.leader.role, 'LEADER');
    assert.equal(data.leader.status, 'ok');
    assert.equal(data.queue.pending, leader, 'queue read from the leader');
    const consensusHosts = calls.filter((u) => u.pathname === '/v1/consensus/status').map((u) => u.origin);
    assert.deepEqual(consensusHosts, [URLS[leader]]);
  });
}

test('overview with split brain is degraded and names no leader', async () => {
  cluster = [
    { base: URLS[0], snapshot: snapshotOf(0, { role: 'LEADER', leader: 0 }) },
    { base: URLS[1], snapshot: snapshotOf(1, { role: 'LEADER', leader: 1 }) },
    { base: URLS[2], snapshot: snapshotOf(2, { role: 'FOLLOWER', leader: 1 }) },
  ];
  const data = await overview();
  assert.equal(data.status, 'degraded');
  assert.equal(data.leader.status, 'ambiguous');
  assert.equal(data.leader.nodeId, null);
  assert.equal(data.leader.wallet, 'unknown');
  assert.deepEqual(data.leader.candidates.map((c) => c.nodeId).sort(), [0, 1]);
});

test('overview without a leader is degraded and names no leader', async () => {
  cluster = [0, 1, 2].map((id) => ({ base: URLS[id], snapshot: snapshotOf(id, { role: 'CANDIDATE', leader: null }) }));
  const data = await overview();
  assert.equal(data.status, 'degraded');
  assert.equal(data.leader.status, 'none');
  assert.equal(data.leader.nodeId, null);
});
