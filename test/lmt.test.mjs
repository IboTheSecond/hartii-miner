import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { parsePasswordOptions, breakEvenDiscountBps, discountPriceWei, lockedFaceWei,
  instantCashPer1000Quai, epochForBlock, LmtTrancheBook, WEI, lockBonusBps, lockDays,
} from '../src/pool/lmt.mjs';
import { checkShare } from '../src/pool/server.mjs';
import { diffToTarget } from '../src/lib/btc.mjs';
import { MinerApp } from '../src/app.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { renderTable } from '../src/ui.mjs';
import { DEFAULT_TEST_QUAI_ADDRESS as ADDR } from '../src/constants.mjs';

const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));

function rpc(port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = ''; const msgs = []; const waiters = [];
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        msgs.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
        waiters.splice(0).forEach((w) => w());
      }
    });
    const next = async (p) => {
      for (;;) {
        const i = msgs.findIndex(p);
        if (i >= 0) return msgs.splice(i, 1)[0];
        await new Promise((r) => waiters.push(r));
      }
    };
    sock.on('connect', () => resolve({ send: (o) => sock.write(JSON.stringify(o) + '\n'), next, close: () => sock.destroy() }));
  });
}

test('LMT password parser extracts d=, lock=0..3 / 3m..12m, and clamps auto-sell floor', () => {
  assert.deepEqual(parsePasswordOptions('d=2048,lock=3,floor=900'), { diff: 2048, lockByte: 3, autoSellFloorBps: 900 });
  assert.deepEqual(parsePasswordOptions('lock=6m;floor=99999'), { diff: null, lockByte: 2, autoSellFloorBps: 3000 });
  assert.deepEqual(parsePasswordOptions('lock=12m'), { diff: null, lockByte: 3, autoSellFloorBps: 0 });
  assert.deepEqual(parsePasswordOptions('x'), { diff: null, lockByte: 0, autoSellFloorBps: 0 });
});

test('LMT BigInt wei pricing matches UnlockDesk.sol floor division and break-even bounds', () => {
  // Desk (contract-layout) locks: bonus fixed at the MINT block (state_processor.go: CalculateCoinbaseValueWithLockup
  // before AddNewLock). Plain locks: bonus at the REDEEM height (RedeemLockedQuai). Both at mint 11,621,711.
  const H = 11621711;
  assert.deepEqual([1, 2, 3].map((b) => lockBonusBps(b, H)), [280, 802, 2006]);
  assert.deepEqual([1, 2, 3].map((b) => lockBonusBps(b, H, { contractLayout: false })), [260, 686, 1420]);
  assert.equal(lockBonusBps(0, H), 0);
  assert.ok(lockBonusBps(3, H + 1_000_000) < lockBonusBps(3, H), 'the bonus shrinks as the mint height grows');
  assert.throws(() => lockBonusBps(3, undefined), /mint block height/);
  assert.deepEqual([1, 2, 3].map((b) => breakEvenDiscountBps(b, H)), [272, 742, 1670]);
  assert.deepEqual([1, 2, 3].map((b) => lockDays(b)), [115.2, 230.4, 467.2], 'a "12-month" lock is ~467 days at 6.4 s blocks');

  const face = lockedFaceWei(1000n * WEI, 3, H);
  assert.equal(face, 1200600000000000000000n); // 1,200.60 QUAI (desk tranche, bonus fixed at mint)
  assert.equal(lockedFaceWei(1000n * WEI, 3, H, { contractLayout: false }), 1142000000000000000000n); // plain lock
  assert.equal(discountPriceWei(face, 1000), (face * 9000n) / 10000n);
  const cashAtBreakEven = instantCashPer1000Quai(3, breakEvenDiscountBps(3, H), H);
  assert.ok(cashAtBreakEven >= 1000n * WEI, 'selling at break-even discount never underperforms 1,000 QUAI');
  assert.equal(epochForBlock(100000, 50000), 3);
});

test('MinerApp tracks Stratum lock=3,floor=800 worker into LmtTrancheBook, snapshot and UI table', async () => {
  const sha = fx('quai-sha-template.json').result;
  sha.target = 'ff'.repeat(32);
  const quai = new QuaiClient({
    fetchImpl: async (_u, o) => {
      const b = JSON.parse(o.body);
      if (b.method === 'quai_getBlockTemplate') return { ok: true, json: async () => ({ result: sha }) };
      return { ok: true, json: async () => ({ result: { hash: '0x' + 'aa'.repeat(32), status: 1 } }) };
    },
  });
  const app = new MinerApp({
    quaiAddress: ADDR, allowTestAddress: true, host: '127.0.0.1', port: 0,
    scrypt: false, kawpow: false, hathor: false, startDifficulty: 0.0001,
    quaiPollMs: 60_000, unlockDesk: '0x0060b2Fb609dDd55420487886D66FdC741d5677C', epochBlocks: 10,
  }, { quai });
  app.workshareReward = 5.0;
  let c;
  try {
    await app.start();
    await new Promise((r) => setTimeout(r, 150));

    c = await rpc(app.sha.port);
    c.send({ id: 1, method: 'mining.subscribe', params: [] });
    await c.next((m) => m.id === 1);
    c.send({ id: 2, method: 'mining.authorize', params: [`${ADDR}.rig7`, 'd=0.000001,lock=3,floor=800'] });
    await c.next((m) => m.id === 2);
    const n = (await c.next((m) => m.method === 'mining.notify')).params;
    const job = app.sha.current;
    const s = [...app.sha.sessions.values()][0];
    const target = diffToTarget(s.diff, app.sha.diff1Bits);
    let winNonce = '00000001';
    for (let i = 1; i < 20000; i++) {
      const hex = i.toString(16).padStart(8, '0');
      const r = checkShare(job, { en1: s.en1, en2: '00000001', ntime: parseInt(n[7], 16), nonce: i, versionBits: null }, 0, 'sha256');
      if (r.hashBig <= target) { winNonce = hex; break; }
    }
    c.send({ id: 3, method: 'mining.submit', params: [`${ADDR}.rig7`, n[0], '00000001', n[7], winNonce] });
    const ack = await c.next((m) => m.id === 3);
    assert.equal(ack.result, true, JSON.stringify(ack));
    await new Promise((r) => setTimeout(r, 200));

    const snap = app.snapshot();
    assert.equal(snap.workers[0].lockByte, 3);
    assert.equal(snap.workers[0].autoSellFloorBps, 800);
    assert.equal(snap.lmt.activeLockedWorkers, 1);
    assert.equal(snap.lmt.trancheCount, 1);
    assert.equal(snap.lmt.tranches[0].networkHits, 1);
    assert.ok(BigInt(snap.lmt.tranches[0].estimatedFaceWei) >= 5n * WEI);

    const table = renderTable(snap);
    assert.match(table, /Liquid Mining Tranches/);
    // Public-RPC work is lock 0: the request is shown, the bonus is NOT counted.
    assert.equal(snap.lmt.appliedLockByte, 0);
    assert.equal(snap.lmt.lockedWorkers[0].bonusApplies, false);
    assert.equal(snap.lmt.lockedWorkers[0].bonusBps, 0);
    assert.equal(snap.lmt.tranches[0].bonusApplies, false);
    assert.equal(snap.lmt.tranches[0].estimatedFaceWei, snap.lmt.tranches[0].estimatedBaseWei, 'no bonus added to lock-0 work');
    assert.match(table, /asked lock 12m: NOT applied/);
  } finally {
    c?.close();
    await app.stop();
  }
});

test('LmtTrancheBook counts the bonus only when the work really carries the lock (plain nodeLockByte vs UnlockDesk contract)', () => {
  const H = 11621711;
  // Plain node lock (no deskAddress): redeem-height bonus (+14.20% = 1420 bps at 11,621,711)
  const ownPlain = new LmtTrancheBook({ appliedLockByte: 3, epochBlocks: 10 });
  const ep = ownPlain.recordWork({ miner: '0x00aa', lockByte: 3, height: H, baseRewardWei: 1000n * WEI, quaiAccepted: true });
  assert.equal(ep.bonusApplies, true);
  assert.equal(ep.bonusBps, 1420);
  assert.equal(ep.estimatedFaceWei, 114200n * WEI / 100n);

  // Desk contract lock (deskAddress configured): mint-height bonus (+20.06% = 2006 bps at 11,621,711)
  const ownDesk = new LmtTrancheBook({ deskAddress: '0x0059B80b1c593Df5D51131e05c695908b30f0660', appliedLockByte: 3, epochBlocks: 10 });
  const ed = ownDesk.recordWork({ miner: '0x00aa', lockByte: 3, height: H, baseRewardWei: 1000n * WEI, quaiAccepted: true });
  assert.equal(ed.bonusApplies, true);
  assert.equal(ed.bonusBps, 2006);
  assert.equal(ed.estimatedFaceWei, 120060n * WEI / 100n);

  const pub = new LmtTrancheBook({ appliedLockByte: 0, epochBlocks: 10 });
  const p = pub.recordWork({ miner: '0x00aa', lockByte: 3, height: H, baseRewardWei: 1000n * WEI, quaiAccepted: true });
  assert.equal(p.bonusApplies, false);
  assert.equal(p.bonusBps, 0);
  assert.equal(p.requestedBonusBps, 1420);
  assert.equal(p.estimatedFaceWei, 1000n * WEI);
  const sum = ownPlain.summary([{ authorized: true, lockByte: 2, worker: 'w', address: '0x00aa' }], H);
  assert.equal(sum.lockedWorkers[0].bonusApplies, false, 'a worker asking lock 2 on lock-3 work gets no lock-2 bonus');
});
