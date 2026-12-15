import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { KawServer } from '../src/kawpow/server.mjs';
import { StatusServer, formatPrometheus } from '../src/status-server.mjs';

test('v0.5.0: StatusServer serves /health and Prometheus /metrics', async () => {
  const snap = {
    version: '0.5.0', mode: 'solo', uptimeSec: 120,
    shaHashrate: 1e12, scryptHashrate: 5e8, kawpowHashrate: 25e6,
    shares: { accepted: 12, rejected: 1, staleAccepted: 0 },
    networkAccepted: 3, workers: [{ worker: 'gpu1' }], lmt: { activeLockedWorkers: 1 },
  };
  const srv = new StatusServer({ host: '127.0.0.1', port: 0, getSnapshot: () => snap, version: '0.5.0' });
  const port = await srv.listen();
  try {
    const h = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(h.status, 200);
    assert.equal((await h.text()).trim(), 'ok');

    const m = await fetch(`http://127.0.0.1:${port}/metrics`);
    assert.equal(m.status, 200);
    const body = await m.text();
    assert.match(body, /hartii_miner_hashrate_hs\{lane="kawpow"\} 25000000/);
    assert.match(body, /hartii_miner_shares_total\{result="accepted"\} 12/);
    assert.match(body, /hartii_miner_lmt_locked_workers 1/);
  } finally {
    await srv.close();
  }
  assert.match(formatPrometheus(snap), /hartii_miner_network_accepted_total 3/);
});

test('v0.5.0: KawServer rejects mixed-case duplicate nonces, caps job.seen, and records eth_submitHashrate', async () => {
  const srv = new KawServer({ host: '127.0.0.1', port: 0, maxSeenPerJob: 4, startDifficulty: 1e-6 });
  const port = await srv.listen();
  const job = { id: 'j1', headerHash: Buffer.alloc(32, 1), seedHash: Buffer.alloc(32, 2), quaiTarget: 1n, height: 100, bits: 0x1d00ffff, seen: new Set() };
  srv.setJob(job, true);

  const sock = net.connect(port, '127.0.0.1');
  const lines = [];
  let waitResolve = null;
  let buf = '';
  sock.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      lines.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
      if (waitResolve) { const r = waitResolve; waitResolve = null; r(); }
    }
  });
  const send = (o) => sock.write(JSON.stringify(o) + '\n');
  const waitForId = async (id) => {
    const t0 = Date.now();
    while (!lines.some((m) => m.id === id)) {
      if (Date.now() - t0 > 3000) throw new Error('timeout waiting for id ' + id);
      await new Promise((r) => { waitResolve = r; setTimeout(r, 50); });
    }
    return lines.find((m) => m.id === id);
  };

  try {
    send({ id: 1, method: 'mining.subscribe', params: [] });
    await waitForId(1);
    send({ id: 2, method: 'mining.authorize', params: ['0x00112233445566778899aabbccddeeff00112233.gpu1', 'x'] });
    await waitForId(2);
    send({ id: 3, method: 'eth_submitHashrate', params: ['0x17d7840', '0x00'] }); // 25,000,000 H/s
    await waitForId(3);
    const sess = [...srv.sessions.values()][0];
    assert.equal(sess.reportedHashrate, 25_000_000);

    const mix = '00'.repeat(32);
    send({ id: 4, method: 'mining.submit', params: ['gpu1', 'j1', '0x000000000000ABCD', '0x' + '01'.repeat(32), '0x' + mix] });
    await waitForId(4);
    // Same nonce in lowercase must be rejected as Duplicate share (code 22)
    send({ id: 5, method: 'mining.submit', params: ['gpu1', 'j1', '0x000000000000abcd', '0x' + '01'.repeat(32), '0x' + mix] });
    const dup = await waitForId(5);
    assert.equal(dup.result, false);
    assert.equal(dup.error[0], 22);

    // Flood 8 distinct nonces -> job.seen must stay capped at maxSeenPerJob (4)
    for (let k = 0; k < 8; k++) {
      const id = 10 + k;
      send({ id, method: 'mining.submit', params: ['gpu1', 'j1', '0x' + (0x1000 + k).toString(16).padStart(16, '0'), '0x' + '01'.repeat(32), '0x' + mix] });
      await waitForId(id);
    }
    assert.ok(job.seen.size <= 4, `expected job.seen.size <= 4, got ${job.seen.size}`);
  } finally {
    sock.destroy();
    await srv.close();
  }
});
