import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlLedger, readLedger, readLedgerTail } from '../src/pool/ledger.mjs';
import { PoolAccounting, hashesPerWorkshare, PART_SCALE } from '../src/pool/accounting.mjs';
import { lockupBonusPct, lockupMultiple, timeFactor, parseCoinbaseEtx, LOCKUP_BLOCKS } from '../src/quai/rewards.mjs';
import { POOL_FEE_PERCENT } from '../src/constants.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'hm-test-'));
// Real Cyprus-1 addresses as the live Quai RPC returns them (checksummed): miners that earned workshare rewards on 2026-12-14.
const A = '0x0022646d0cbf8456E6f9f5a5dD6BBB9754ed30f1', B = '0x0004bd2675df7f120FfF0F14a31E203C449B4B81', C = '0x0033A4774088d0389D6068d4de12DCB0a7103752';

test('ledger: append, torn last line is isolated, reader skips it, rotation keeps every record', () => {
  const dir = tmp();
  let l = new JsonlLedger(dir, 'shares', { syncMs: 0 });
  for (let i = 0; i < 3; i++) l.append({ k: 'share', i });
  l.close();
  appendFileSync(join(dir, 'shares.jsonl'), '{"k":"share","i":3,"tor'); // simulated crash mid-write
  l = new JsonlLedger(dir, 'shares', { syncMs: 0 });
  l.append({ k: 'share', i: 4 }, { sync: true }); l.close();
  const r = readLedger(dir, 'shares');
  assert.deepEqual(r.records.map((x) => x.i), [0, 1, 2, 4]); assert.equal(r.skipped, 1, 'the torn fragment is skipped, the new record is intact');
  // rotation: tiny maxBytes forces several files, nothing lost, order kept
  const d2 = tmp(); const small = new JsonlLedger(d2, 'rounds', { syncMs: 0, maxBytes: 300 });
  for (let i = 0; i < 20; i++) small.append({ k: 'round', i }); small.close();
  assert.ok(readdirSync(d2).length > 2, 'rotated into several files');
  assert.deepEqual(readLedger(d2, 'rounds').records.map((x) => x.i), [...Array(20).keys()]);
  const tail = readLedgerTail(d2, 'rounds', (picked) => picked.length < 5);
  assert.deepEqual(tail.map((x) => x.i), [15, 16, 17, 18, 19], 'tail read returns the newest records in order');
});

test('PPLNS: window of N workshares, oldest share counted partially, fractions sum to 1, fee recorded per round', () => {
  const dir = tmp(); let t = 1000;
  const acc = new PoolAccounting({ dir, feePercent: POOL_FEE_PERCENT, windowWorkshares: 2, poolAddress: C, ledgerOpts: { syncMs: 0 }, now: () => t++ });
  assert.equal(POOL_FEE_PERCENT, 1);
  // A: 3 shares of 0.5, B: 2 shares of 0.5 (A, A, A, B, B in time order). Window N=2 = newest 4 shares: A(0.5) A(0.5)... see below.
  for (const [addr, w] of [[A, 0.5], [A, 0.5], [A, 0.5], [B, 0.5], [B, 0.5]]) acc.recordShare({ lane: 'sha256', address: addr, worker: 'w', diff: 1, weight: w });
  const sp = acc.split();
  assert.equal(sp.weight, 2); assert.equal(sp.shares, 4);
  assert.equal(sp.parts[B], 1 * PART_SCALE); assert.equal(sp.parts[A], 1 * PART_SCALE, 'newest 4 shares: B,B and A,A = half each; the oldest A share is outside the window');
  // partial oldest share: a heavy new share pushes the old ones out and is itself clipped to N
  acc.recordShare({ lane: 'sha256', address: C, worker: 'w', diff: 1, weight: 5 });
  const sp2 = acc.split(); assert.deepEqual(Object.keys(sp2.parts), [C]); assert.equal(sp2.weight, 2);
  const r = acc.recordRound({ lane: 'sha256', hash: '0x' + 'aa'.repeat(32), status: 1, height: 100 });
  assert.equal(r.feePercent, 1); assert.equal(r.total, 2 * PART_SCALE); assert.equal(r.coinbase, C);
  assert.equal(acc.recordRound({ lane: 'sha256', hash: '0x' + 'aa'.repeat(32), status: 1 }), null, 'same workshare hash is one round only');
  assert.equal(acc.recordRound({ lane: 'sha256', hash: '0x' + 'bb'.repeat(32), status: 0 }), null, 'status 0 (sub-share) is not a reward event');
  assert.equal(acc.recordRound({ lane: 'sha256', hash: null, status: 1 }), null);
  acc.close();
  // restart: window and round dedupe come back from the ledgers
  const acc2 = new PoolAccounting({ dir, windowWorkshares: 2, poolAddress: C, ledgerOpts: { syncMs: 0 } });
  assert.deepEqual(Object.keys(acc2.split().parts), [C]); assert.equal(acc2.roundCount, 1);
  assert.equal(acc2.recordRound({ lane: 'sha256', hash: '0x' + 'aa'.repeat(32), status: 1 }), null, 'dedupe survives a restart');
  acc2.close();
  assert.throws(() => new PoolAccounting({ dir, feePercent: 100 }), /below 100/);
});

test('PPLNS: fewer shares than the window means the whole history is the window; weights normalise SHA and Scrypt', () => {
  const dir = tmp(); const acc = new PoolAccounting({ dir, windowWorkshares: 2, ledgerOpts: { syncMs: 0 } });
  acc.recordShare({ lane: 'scrypt', address: A, worker: 'a', diff: 1, weight: 0.1 }); acc.recordShare({ lane: 'sha256', address: B, worker: 'b', diff: 1, weight: 0.3 });
  const sp = acc.split(); assert.equal(sp.total, Math.round(0.4 * PART_SCALE)); assert.equal(sp.parts[B] / sp.total, 0.75);
  // one workshare = 2^256 / (target+1) hashes: a real mainnet target gives about 1.3e17 hashes
  assert.ok(Math.abs(hashesPerWorkshare('000000000000008e050000000000000000000000000000000000000000000000') / 1.2989e17 - 1) < 1e-3);
  assert.equal(hashesPerWorkshare('ff'.repeat(32)), 1);
  acc.close();
});

test('rewards: lockup bonus matches go-quai arithmetic at the live block; time factor; coinbase ETX parsing', () => {
  const b = 11621428; // block number read from the live RPC on 2026-12-14
  assert.deepEqual([1, 2, 3].map((l) => lockupBonusPct(l, b)), [2.808, 8.025, 20.062]);
  assert.equal(lockupBonusPct(0, b), 0); assert.equal(lockupBonusPct(1, 100), 0, 'no bonus before block 2 * BlocksPerMonth');
  assert.equal(lockupMultiple(1, 1000000), 103500, 'year 0: first-year multiple'); assert.equal(lockupMultiple(3, 9 * 6307200), 101562, 'after year 4: terminal multiple');
  assert.ok(lockupBonusPct(3, b + 6307200) < lockupBonusPct(3, b), 'the bonus decays as the chain ages');
  assert.deepEqual(LOCKUP_BLOCKS, [241920, 1555200, 3110400, 6307200]);
  assert.equal(timeFactor({ algo: 'sha256', ntime: 1000, signatureTime: 1000 }), 1);
  assert.equal(timeFactor({ algo: 'sha256', ntime: 1003, signatureTime: 1000 }), 1);
  assert.equal(timeFactor({ algo: 'sha256', ntime: 1030, signatureTime: 1000 }), 0.7);
  assert.equal(timeFactor({ algo: 'sha256', ntime: 1999, signatureTime: 1000 }), 0.7);
  assert.equal(timeFactor({ algo: 'scrypt', ntime: 1018, signatureTime: 1000 }), 0.7);
  assert.ok(Math.abs(timeFactor({ algo: 'scrypt', ntime: 1010, signatureTime: 1000 }) - 0.86) < 1e-9);
  // an ETX exactly as the live node returned it (block 0xb1541f, 2026-12-14)
  const e = parseCoinbaseEtx({ input: '0x006a82a32cae4e478ec4795a7b0e641e08348c8a72d6f2081924cce28e092caaac', to: A, value: '0x5d20e2c01cde6516' });
  assert.equal(e.lock, 0); assert.equal(e.hash, '0x6a82a32cae4e478ec4795a7b0e641e08348c8a72d6f2081924cce28e092caaac'); assert.equal(e.value, 0x5d20e2c01cde6516n);
  assert.equal(parseCoinbaseEtx({ input: '0x00', to: A, value: '0x1' }), null);
});
