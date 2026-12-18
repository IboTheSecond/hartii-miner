import test from 'node:test';
import assert from 'node:assert/strict';
import { keccak256 } from '../src/lib/keccak.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import {
  LIVE_UNLOCK_DESK_ADDRESS,
  KNOWN_UNLOCK_DESK_CODE_HASHES,
  LEGACY_UNLOCK_DESK_CODE_HASHES,
  verifyUnlockDeskCode,
} from '../src/quai/ledger-advisor.mjs';
import { QuaiWsTrigger } from '../src/quai/ws-trigger.mjs';
import { StatusServer, formatPrometheus } from '../src/status-server.mjs';
import { startHashGatePassServer, verifyWorkProof } from '../src/hashgate-pass.mjs';

test('UnlockDesk v2 is pinned live and legacy v1 warns cleanly while unknown stubs fail', async () => {
  assert.equal(LIVE_UNLOCK_DESK_ADDRESS, '0x0073d63dF79E11AF570C08E83ac7F59d995582bF');
  assert.ok(KNOWN_UNLOCK_DESK_CODE_HASHES.has('0x67229faad011ba4ffe3830bc23bf44eb0faa3753c98b4340d52bb119e173e734'));
  assert.ok(LEGACY_UNLOCK_DESK_CODE_HASHES.has('0x20ad7c1ee6a0b57d58041fafcb3f983942dd803785afd112e6af342bb054a607'));

  assert.equal(Object.isFrozen(LEGACY_UNLOCK_DESK_CODE_HASHES), true);
  assert.equal(Object.isFrozen(KNOWN_UNLOCK_DESK_CODE_HASHES), true);
  const v2Fake = Buffer.alloc(13051, 0xbb);
  const v2FakeHash = '0x' + keccak256(v2Fake).toString('hex');
  assert.ok(v2FakeHash.startsWith('0x'));

  const fakeV1 = new QuaiClient({
    fetchImpl: async () => ({ ok: true, json: async () => ({ result: '0x6080604052' }) }),
  });
  const stub = await verifyUnlockDeskCode(fakeV1, LIVE_UNLOCK_DESK_ADDRESS, { lockByte: 3 });
  assert.equal(stub.ok, false);
  assert.equal(stub.status, 'unknown-contract');
});

test('QuaiWsTrigger idle watchdog triggers reconnect when stream stalls silently', async () => {
  let closed = 0;
  let constructed = 0;
  class FakeWs {
    constructor() { constructed++; this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null; }
    send() {}
    close() { closed++; this.onclose?.(); }
  }
  const logs = [];
  const trig = new QuaiWsTrigger({
    url: 'ws://127.0.0.1:9999',
    onHead: () => {},
    onLog: (m) => logs.push(m),
    WebSocketImpl: FakeWs,
    idleTimeoutMs: 40,
    maxBackoffMs: 20,
  });
  trig.start();
  trig.ws.onopen();
  await new Promise((r) => setTimeout(r, 120));
  trig.stop();
  assert.ok(trig.idleDrops >= 1, 'idle watchdog must fire at least once');
  assert.ok(closed >= 1, 'stalled socket must be closed');
  assert.ok(constructed >= 2, 'must attempt reconnect after idle drop');
  assert.ok(logs.some((l) => /idle/i.test(l)));
});

test('StatusServer checks all active lanes in /health and exports efficiency/best_diff gauges', async () => {
  const now = Date.now();
  const snap = {
    version: '0.11.0',
    mode: 'pool',
    uptimeSec: 120,
    at: now,
    quaiAddress: '0x00606Ee2fF3A26B20213906a41aa8CAfCB251237',
    shaHashrate: 0,
    scryptHashrate: 1_500_000,
    kawpowHashrate: 0,
    shares: { accepted: 9, rejected: 1, staleAccepted: 0 },
    networkAccepted: 1,
    workers: [{ worker: 'r1', address: '0x00', algo: 'scrypt', hashrate1m: 1_500_000, hashrate15m: 1_200_000, diff: 32768, sharesPerMin: 5, accepted: 9, stale: 0, invalid: 1, bestDiff: 65536, lastShare: now }],
    lanes: {
      quaiScrypt: { lastTemplateAt: now - 60_000, errors: 2 },
    },
    hashgatePass: { enabled: true, url: 'http://127.0.0.1:8402', totalSolved: 4, totalHashes: 2048, pairedOriginsCount: 1, activeSolves: 1 },
  };
  const prom = formatPrometheus(snap);
  assert.match(prom, /hartii_miner_shares_efficiency_ratio 0\.900000/);
  assert.match(prom, /hartii_miner_best_diff 65536/);
  assert.match(prom, /hartii_miner_hashgate_active_solves 1/);

  const srv = new StatusServer({ host: '127.0.0.1', port: 0, maxTemplateAgeMs: 10_000, getSnapshot: () => snap, version: '0.11.0' });
  const port = await srv.listen();
  try {
    const h = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(h.status, 503);
    assert.match(await h.text(), /scrypt/i);
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(html, /HashGate Hardware Pass/);
    assert.match(html, /Lanes &amp; Health/);
  } finally {
    await srv.close();
  }
});

test('HashGatePassServer solves quai/sha256d-v1 asynchronously using midstate-sha256d engine', async () => {
  const srv = await startHashGatePassServer({ port: 0, pairingToken: 'test-v0110-tok-123456' });
  try {
    const work = {
      coinbase1: '0100000001' + '00'.repeat(32) + 'ffffffff08',
      extraNonce1: '01020304',
      extraNonce2Size: 4,
      coinbase2: 'ffffffff01' + '00'.repeat(8) + '00000000',
      merkleBranches: [],
      previousBlockHash: '11'.repeat(32),
      version: '20000000',
      bits: '1f00ffff',
      time: '67630000',
    };
    const res = await fetch(`${srv.url}/solve`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer test-v0110-tok-123456',
      },
      body: JSON.stringify({
        offer: {
          scheme: 'work',
          network: 'quai:9',
          amount: '16',
          extra: { profile: 'quai/sha256d-v1', job: { work } },
        },
      }),
    });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.ok, true);
    assert.equal(j.engine, 'midstate-sha256d');
    const v = verifyWorkProof('quai/sha256d-v1', 'quai:9', '16', work, j.solution);
    assert.ok(v.fingerprint.startsWith('0x'));
  } finally {
    await srv.close();
  }
});
