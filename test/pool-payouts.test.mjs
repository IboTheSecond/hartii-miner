import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PoolAccounting } from '../src/pool/accounting.mjs';
import { readLedger } from '../src/pool/ledger.mjs';
import { findRewards, buildReport, splitRound, loadRounds, loadPaid, markPaid, toCsv, renderText, fmtQuai, parseQuai } from '../scripts/quai-payouts.mjs';

const A = '0x0022646d0cbf8456E6f9f5a5dD6BBB9754ed30f1', B = '0x0004bd2675df7f120FfF0F14a31E203C449B4B81', POOL = '0x0033A4774088d0389D6068d4de12DCB0a7103752';
const SCRIPT = fileURLToPath(new URL('../scripts/quai-payouts.mjs', import.meta.url));
const H1 = '0x' + '11'.repeat(32), H2 = '0x' + '22'.repeat(32), H3 = '0x' + '33'.repeat(32);
const REWARD = 0x5d20e2c01cde6516n; // the workshare reward a live block paid on 2026-12-14 (about 6.7 QUAI)

function makeRounds() {
  const dir = mkdtempSync(join(tmpdir(), 'hm-pay-')); let t = 1;
  const acc = new PoolAccounting({ dir, feePercent: 1, windowWorkshares: 2, poolAddress: POOL, ledgerOpts: { syncMs: 0 }, now: () => t++ });
  acc.recordShare({ lane: 'sha256', address: A, worker: 'w', diff: 1, weight: 1.5 }); acc.recordShare({ lane: 'sha256', address: B, worker: 'w', diff: 1, weight: 0.5 });
  acc.recordRound({ lane: 'sha256', hash: H1, status: 1, height: 1000 });   
  acc.recordRound({ lane: 'sha256', hash: H2, status: 1, height: 1010 });
  acc.recordRound({ lane: 'sha256', hash: H3, status: 1, height: 1020 });
  acc.close(); return dir;
}
const etx = (hash, to, value, lock = 0) => ({ etxType: '0x1', input: '0x' + lock.toString(16).padStart(2, '0') + hash.slice(2), to, value: '0x' + value.toString(16) });
function mockChain({ tip = 1100, blocks = {}, index = {} } = {}) {
  const calls = [];
  const call = async (m, p) => {
    calls.push(m);
    if (m === 'quai_blockNumber') return '0x' + tip.toString(16);
    if (m === 'quai_getCoinbaseTxForWorkShareHash') { if (index[p[0]]) return index[p[0]]; throw new Error('no block found for workshare hash'); }
    if (m === 'quai_getBlockByNumber') return { outboundEtxs: blocks[parseInt(p[0], 16)] || [] };
    throw new Error('unexpected ' + m);
  };
  return { call, calls };
}

test('money maths: fee in basis points per round, integer split, dust stays with the pool, nothing exceeds the reward', () => {
  const round = { feePercent: 1, total: 3, parts: { [A]: 2, [B]: 1 } };
  const s = splitRound(round, 1000n);
  assert.equal(s.net, 990n); assert.equal(s.owed[A], 660n); assert.equal(s.owed[B], 330n); assert.equal(s.poolKeeps, 10n);
  const odd = splitRound({ feePercent: 1, total: 3, parts: { [A]: 1, [B]: 1, x: 1 } }, 100n); // 99 net / 3
  assert.equal(Object.values(odd.owed).reduce((a, b) => a + b, 0n) + odd.poolKeeps, 100n);
  const real = splitRound({ feePercent: 1, total: 2e12, parts: { [A]: 1.5e12, [B]: 0.5e12 } }, REWARD);
  assert.equal(real.owed[A] + real.owed[B] + real.poolKeeps, REWARD); assert.ok(real.poolKeeps >= REWARD / 100n);
  assert.equal(fmtQuai(REWARD), '6.710612'); assert.equal(parseQuai('6.5'), 6500000000000000000n);
});

test('payout list: reward found by scanning later blocks, per-address QUAI after fee, lockup state, unresolved rounds named', async () => {
  const dir = makeRounds(); const { rounds } = loadRounds(dir);
  assert.equal(rounds.length, 3);
  const chain = mockChain({ tip: 1030, blocks: { 1003: [etx(H1, POOL, REWARD)], 1013: [etx(H2, POOL, REWARD), etx('0x' + '99'.repeat(32), A, 5n)] } }); // H3 (height 1020) is still within the look-ahead
  const { found, tip } = await findRewards({ rounds, call: chain.call, lookahead: 32 });
  assert.equal(found.size, 2); assert.equal(found.get(H1).blockNumber, 1003); assert.equal(found.get(H1).value, REWARD);
  const rep = buildReport({ rounds, found, tip, lookahead: 32 });
  assert.equal(rep.unresolved.length, 1); assert.equal(rep.unresolved[0].state, 'pending');
  const a = rep.rows.find((r) => r.address.toLowerCase() === A.toLowerCase()), b = rep.rows.find((r) => r.address.toLowerCase() === B.toLowerCase());
  const per = splitRound(rounds[0], REWARD).owed;
  assert.equal(a.owedWei, (per[A] ?? per[A.toLowerCase()]) * 2n, 'two settled rounds with the same split');
  assert.ok(a.owedWei > b.owedWei);
  assert.equal(a.redeemableQuai, '0.000000', 'lockup byte 0: not redeemable until 241,920 blocks after the carrying block'); assert.equal(a.nextUnlockBlock, 1003 + 241920);
  assert.match(renderText(rep), /Locked = the reward exists on-chain/); assert.match(toCsv(rep), /^address,owed_quai/);
  // after the lockup the same rewards are redeemable
  const later = buildReport({ rounds, found, tip: 1003 + 241920 + 20, lookahead: 32 });
  const la = later.rows.find((r) => r.address === a.address); assert.equal(la.redeemableQuai, la.owedQuai);
});

test('payout list: a reward that never appears is "not-found", never guessed; --assume-reward is labelled; --no-chain gives shares only', async () => {
  const dir = makeRounds(); const { rounds } = loadRounds(dir);
  const { found, tip } = await findRewards({ rounds, call: mockChain({ tip: 2000 }).call, lookahead: 32 });
  const rep = buildReport({ rounds, found, tip, lookahead: 32 });
  assert.equal(found.size, 0); assert.ok(rep.unresolved.every((u) => u.state === 'not-found')); assert.match(renderText(rep), /do not pay those/);
  assert.ok(rep.rows.every((r) => r.owedWei === undefined || r.owedWei === 0n));
  const assumed = buildReport({ rounds, found, tip, assumeRewardWei: parseQuai('6.7'), lookahead: 32 });
  assert.ok(assumed.rows.every((r) => r.assumed)); assert.match(renderText(assumed), /ASSUMED/);
  const sharesOnly = buildReport({ rounds, found: new Map(), tip: 0, chain: false });
  assert.ok(sharesOnly.rows.every((r) => r.sharesOnlyRounds > 0)); assert.equal(sharesOnly.rows.reduce((a, r) => a + r.sharesOnlyRounds, 0).toFixed(6), '3.000000', 'three rounds, fractions sum to one each');
});

test('the node index is tried first and used when it answers', async () => {
  const dir = makeRounds(); const { rounds } = loadRounds(dir);
  const chain = mockChain({ tip: 1100, index: { [H1]: { input: etx(H1, POOL, REWARD).input, to: POOL, value: '0x' + REWARD.toString(16), blockNumber: '0x3ec' } } });
  const { found } = await findRewards({ rounds, call: chain.call });
  assert.equal(found.get(H1).via, 'quai_getCoinbaseTxForWorkShareHash'); assert.equal(found.get(H1).blockNumber, 0x3ec);
});

test('mark-paid: local file only, only redeemable rewards unless --include-locked, paid pairs drop out of the next list', async () => {
  const dir = makeRounds(); const { rounds } = loadRounds(dir);
  const blocks = { 1003: [etx(H1, POOL, REWARD)] };
  const { found, tip } = await findRewards({ rounds, call: mockChain({ tip: 1100, blocks }).call });
  let rep = buildReport({ rounds, found, tip });
  assert.equal(markPaid({ rep, dir }).length, 0, 'locked rewards are not marked paid by default');
  assert.ok(markPaid({ rep, dir, includeLocked: true, tx: '0xabc' }).length >= 1);
  const paid = loadPaid(dir); assert.ok(paid.size >= 1);
  rep = buildReport({ rounds, found, tip, paid });
  assert.ok(rep.rows.every((r) => !r.rounds.includes(rounds[0].id)), 'a paid (round, address) pair is not listed again');
  assert.ok(buildReport({ rounds, found, tip, paid, includeAll: true }).rows.some((r) => r.rounds.includes(rounds[0].id)), '--all shows them');
  assert.equal(readLedger(dir, 'paid').records[0].tx, '0xabc');
});

test('the CLI runs offline in --no-chain mode and the script contains no way to sign or send', () => {
  const dir = makeRounds();
  const r = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--no-chain', '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); const j = JSON.parse(r.stdout); assert.match(j.note, /Nothing was signed or sent/); assert.equal(j.unresolved.length, 3);
  const src = readFileSync(SCRIPT, 'utf8');
  for (const bad of ['sendTransaction', 'signTransaction', 'eth_sendRaw', 'quai_sendRaw', 'sendRawTransaction', 'privateKey', 'mnemonic']) assert.ok(!src.includes(bad), `no ${bad} in the payout tool`);
});
