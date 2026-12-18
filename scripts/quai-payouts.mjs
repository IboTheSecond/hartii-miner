#!/usr/bin/env node
// READ-ONLY payout list for pool mode. Reads the round ledger (rounds*.jsonl) written by the pool, looks up the real on-chain
// reward of each node-accepted workshare, and prints what every miner address is owed after the pool fee.
// It never signs and never sends: the operator pays the list from his own wallet. --mark-paid only appends to a LOCAL file (paid.jsonl).
//
//   node scripts/quai-payouts.mjs [--dir <dataDir>] [--rpc <url[,url...]>] [--csv|--json] [--all]
//        [--min <QUAI>] [--lookahead <blocks>] [--assume-reward <QUAI>] [--no-chain]
//        [--mark-paid [--include-locked] [--tx <hash>]]
//
// How the reward is found on-chain (go-quai core/worker.go, workshare reward loop; verified against live blocks 2026-12-14):
// a workshare included in a block is paid by a coinbase ETX in a LATER block of the zone (it appears in `outboundEtxs`,
// etxType 0x1, `to` = the share's coinbase = the pool address, `value` = the reward, `input` = lockup byte + the 32-byte workshare hash).
// The pool matches on that hash (the `hash` the node returned from quai_submitShaBlock). If a round's hash is not found within
// `lookahead` blocks it is reported as unresolved, never guessed. The reward is LOCKED on-chain: lockup byte 0 means it is redeemed
// 2 weeks of blocks (241,920 blocks, about 17 days at the measured 6 s block time) after the block that carries the ETX
// (core/state_processor.go RedeemLockedQuai, params.LockupByteToBlockDepth), so a pool pays from float or waits.
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { QuaiClient } from '../src/quai/client.mjs';
import { DEFAULTS } from '../src/constants.mjs';
import { homeDir } from '../src/config.mjs';
import { readLedger, JsonlLedger } from '../src/pool/ledger.mjs';
import { LOCKUP_BLOCKS, parseCoinbaseEtx, creditedCoinbaseWei } from '../src/quai/rewards.mjs';

const WEI = 10n ** 18n;
export const fmtQuai = (wei) => { const neg = wei < 0n, w = neg ? -wei : wei; return `${neg ? '-' : ''}${w / WEI}.${(w % WEI).toString().padStart(18, '0').slice(0, 6)}`; };
export const parseQuai = (s) => { const [i, f = ''] = String(s).split('.'); return BigInt(i || '0') * WEI + BigInt((f + '0'.repeat(18)).slice(0, 18)); };

export function loadRounds(dir) { const { records, skipped } = readLedger(dir, 'rounds'); return { rounds: records.filter((r) => r.k === 'round'), skipped }; }
export function loadPaid(dir) { const { records } = readLedger(dir, 'paid'); return new Set(records.filter((r) => r.k === 'paid').map((r) => `${r.round}|${r.address.toLowerCase()}`)); }

/**
 * Locate the coinbase ETX of every round hash in blocks (round.height, round.height + lookahead].
 * Scans per round around its recorded height (stopping for that round as soon as its ETX is found, and caching fetched blocks),
 * persists hits to `rewards.jsonl` when `dir` is provided, and marks unreached rounds `found.unscanned` instead of `not-found`.
 */
export async function findRewards({ rounds, call, lookahead = 32, maxBlocks = 4000, paid = new Set(), dir = null, includeAll = false, log = () => {} }) {
  const tip = parseInt(await call('quai_blockNumber', []), 16);
  const want = new Map(rounds.filter((r) => r.hash && r.height != null).map((r) => [r.hash.toLowerCase(), r]));
  const found = new Map();
  const unscanned = new Set();
  found.unscanned = unscanned;
  if (!want.size) return { found, tip, scanned: 0, unscanned };

  // Preload cached reward ETXs from rewards.jsonl so long-lived pools do not re-scan historical blocks
  if (dir) {
    const { records } = readLedger(dir, 'rewards');
    for (const rec of records) {
      if (rec?.k === 'reward' && rec.hash && want.has(String(rec.hash).toLowerCase())) {
        found.set(String(rec.hash).toLowerCase(), {
          value: BigInt(rec.value),
          lock: rec.lock ?? 0,
          blockNumber: rec.blockNumber,
          to: rec.to,
          contract: rec.contract ?? null,
          delegate: rec.delegate ?? null,
          via: rec.via || 'cache',
        });
      }
    }
  }

  const newlyFound = [];
  const recordHit = (hash, hit) => {
    found.set(hash, hit);
    newlyFound.push({ hash, ...hit });
  };

  const isRoundFullyPaid = (r) => {
    const addrs = Object.keys(r.parts || {});
    return addrs.length > 0 && addrs.every((a) => paid.has(`${r.id}|${a.toLowerCase()}`));
  };

  // Prioritize unpaid rounds first so paid history never starves active payouts
  const orderedRounds = [...want.values()].filter((r) => !found.has(r.hash.toLowerCase()));
  if (!includeAll && paid.size) {
    orderedRounds.sort((a, b) => Number(isRoundFullyPaid(a)) - Number(isRoundFullyPaid(b)));
  }

  // 1) the node's own index, when the endpoint serves it
  for (const r of orderedRounds) {
    if (!includeAll && paid.size && isRoundFullyPaid(r)) continue;
    const hash = r.hash.toLowerCase();
    try {
      const tx = await call('quai_getCoinbaseTxForWorkShareHash', [hash]);
      const e = tx && parseCoinbaseEtx({ input: tx.input, to: tx.to, value: tx.value });
      if (e && e.hash.toLowerCase() === hash) {
        recordHit(hash, { value: e.value, lock: e.lock, blockNumber: parseInt(tx.blockNumber, 16), to: e.to, contract: e.contract, delegate: e.delegate, via: 'quai_getCoinbaseTxForWorkShareHash' });
      }
    } catch { /* public RPC often answers "no block found for workshare hash": fall back to per-round height scanning */ }
  }

  // 2) scan around each pending round's recorded block height, stopping per round as soon as its hash is found
  const fetched = new Set();
  let scanned = 0;
  let warnedCap = false;
  for (const r of orderedRounds) {
    const hash = r.hash.toLowerCase();
    if (found.has(hash)) continue;
    if (!includeAll && paid.size && isRoundFullyPaid(r)) {
      unscanned.add(hash);
      continue;
    }
    const maxH = Math.min(tip, r.height + lookahead);
    let complete = true;
    for (let h = r.height + 1; h <= maxH; h++) {
      if (found.has(hash)) break;
      if (fetched.has(h)) continue;
      if (scanned >= maxBlocks) {
        complete = false;
        if (!warnedCap) {
          warnedCap = true;
          log(`warning: reached maxBlocks=${maxBlocks} scan budget this run; remaining rounds are marked unscanned (re-run to continue)`);
        }
        break;
      }
      fetched.add(h);
      const b = await call('quai_getBlockByNumber', ['0x' + h.toString(16), true]);
      scanned++;
      for (const etx of b?.outboundEtxs || []) {
        if (etx.etxType !== '0x1') continue;
        const e = parseCoinbaseEtx(etx);
        if (!e) continue;
        const k = e.hash.toLowerCase();
        if (want.has(k) && !found.has(k)) {
          recordHit(k, { value: e.value, lock: e.lock, blockNumber: h, to: e.to, contract: e.contract, delegate: e.delegate, via: 'scan' });
        }
      }
    }
    if (!found.has(hash) && !complete) unscanned.add(hash);
  }

  if (dir && newlyFound.length) {
    const cacheLog = new JsonlLedger(dir, 'rewards', { syncMs: 0 });
    try {
      for (const x of newlyFound) {
        cacheLog.append({
          k: 'reward',
          hash: x.hash,
          value: x.value.toString(),
          lock: x.lock,
          blockNumber: x.blockNumber,
          to: x.to ?? null,
          contract: x.contract ?? null,
          delegate: x.delegate ?? null,
          via: x.via,
        });
      }
    } finally {
      cacheLog.close();
    }
  }

  return { found, tip, scanned, unscanned };
}

/** Pure: the money maths. feePercent comes from each round (what the pool promised at the time), so changing the config later cannot rewrite history. */
export function splitRound(round, rewardWei) {
  const feeBps = BigInt(Math.round((round.feePercent ?? 0) * 100));
  const net = rewardWei * (10000n - feeBps) / 10000n;
  const total = BigInt(round.total || 0);
  const owed = {}; let paidOut = 0n;
  if (total > 0n) for (const [addr, p] of Object.entries(round.parts)) { const v = net * BigInt(p) / total; owed[addr] = v; paidOut += v; }
  return { owed, poolKeeps: rewardWei - paidOut, net };
}

/** Pure: build the report from rounds + found rewards + already-paid set. */
export function buildReport({ rounds, found, tip, paid = new Set(), includeAll = false, assumeRewardWei = null, minWei = 0n, lookahead = 32, chain = true }) {
  const byAddr = new Map(); const unresolved = []; let poolKeepsWei = 0n, rewardTotalWei = 0n;
  for (const r of rounds) {
    const rKey = String(r.hash || '').toLowerCase();
    const hit = chain ? found.get(rKey) : null;
    const frac = (a) => (r.total ? Number(BigInt(r.parts[a])) / r.total : 0);

    // 1. Verify ETX recipient matches round.coinbase (protects operator against rogue RPC payee swaps)
    if (hit && r.coinbase && hit.to && String(hit.to).toLowerCase() !== String(r.coinbase).toLowerCase()) {
      unresolved.push({ id: r.id, hash: r.hash, height: r.height, state: 'wrong-payee', paidTo: hit.to, expectedCoinbase: r.coinbase });
      for (const a of Object.keys(r.parts)) {
        const m = byAddr.get(a.toLowerCase()) || blank(a);
        m.unresolvedRounds.push(r.id);
        byAddr.set(a.toLowerCase(), m);
      }
      continue;
    }

    // 2. Contract-locked ETXs (53/73-byte input): reward is owned by the lockup smart contract (e.g. UnlockDesk), not directly EOA-redeemable
    if (hit && hit.contract) {
      const credited = creditedCoinbaseWei(hit.value, hit.lock ?? 0, hit.blockNumber, { contract: true });
      unresolved.push({
        id: r.id,
        hash: r.hash,
        height: r.height,
        state: 'locked-in-contract',
        contract: hit.contract,
        delegate: hit.delegate ?? null,
        lock: hit.lock ?? 0,
        rawQuai: fmtQuai(hit.value),
        creditedQuai: fmtQuai(credited),
      });
      for (const a of Object.keys(r.parts)) {
        const m = byAddr.get(a.toLowerCase()) || blank(a);
        m.unresolvedRounds.push(r.id);
        byAddr.set(a.toLowerCase(), m);
      }
      continue;
    }

    let value = hit ? creditedCoinbaseWei(hit.value, hit.lock ?? 0, hit.blockNumber, { contract: false }) : null;
    let basis = hit ? 'on-chain' : null;
    if (value == null && assumeRewardWei != null) { value = assumeRewardWei; basis = 'ASSUMED'; }
    if (value == null) {
      const wasUnscanned = Boolean(chain && found?.unscanned?.has(rKey));
      const state = !chain ? 'shares-only' : wasUnscanned ? 'unscanned' : (r.height != null && tip < r.height + lookahead ? 'pending' : 'not-found');
      unresolved.push({ id: r.id, hash: r.hash, height: r.height, state });
      for (const a of Object.keys(r.parts)) { const m = byAddr.get(a.toLowerCase()) || blank(a); m.sharesOnlyRounds += frac(a); m.unresolvedRounds.push(r.id); byAddr.set(a.toLowerCase(), m); }
      continue;
    }
    const sp = splitRound(r, value); rewardTotalWei += value; poolKeepsWei += sp.poolKeeps;
    const unlockBlock = hit ? hit.blockNumber + (LOCKUP_BLOCKS[hit.lock] ?? LOCKUP_BLOCKS[0]) : null;
    for (const [a, v] of Object.entries(sp.owed)) {
      const key = a.toLowerCase(), m = byAddr.get(key) || blank(a);
      const isPaid = paid.has(`${r.id}|${key}`);
      m.rounds.push({ id: r.id, wei: v, basis, paid: isPaid, lock: hit?.lock ?? null, unlockBlock, redeemable: unlockBlock != null ? tip >= unlockBlock : null });
      byAddr.set(key, m);
    }
  }
  const rows = [...byAddr.values()].map((m) => {
    const open = m.rounds.filter((x) => includeAll || !x.paid);
    const owedWei = open.reduce((a, x) => a + x.wei, 0n);
    const redeemableWei = open.filter((x) => x.redeemable).reduce((a, x) => a + x.wei, 0n);
    const lockedWei = owedWei - redeemableWei;
    const unlocks = open.filter((x) => x.unlockBlock != null && !x.redeemable).map((x) => x.unlockBlock);
    return { address: m.address, owedWei, owedQuai: fmtQuai(owedWei), redeemableQuai: fmtQuai(redeemableWei), lockedQuai: fmtQuai(lockedWei), nextUnlockBlock: unlocks.length ? Math.min(...unlocks) : null, rounds: open.map((x) => x.id), assumed: open.some((x) => x.basis === 'ASSUMED'),
      sharesOnlyRounds: +m.sharesOnlyRounds.toFixed(6), unresolvedRounds: m.unresolvedRounds, atOrAboveMin: owedWei >= minWei, _open: open };
  }).filter((r) => r.owedWei > 0n || r.sharesOnlyRounds > 0).sort((a, b) => (b.owedWei > a.owedWei ? 1 : b.owedWei < a.owedWei ? -1 : 0));
  return { tip, rows, unresolved, rewardTotalQuai: fmtQuai(rewardTotalWei), poolKeepsQuai: fmtQuai(poolKeepsWei) };
}
const blank = (address) => ({ address, rounds: [], sharesOnlyRounds: 0, unresolvedRounds: [] });

export const toCsv = (rep) => ['address,owed_quai,redeemable_quai,locked_quai,next_unlock_block,rounds,unresolved_rounds,shares_only_rounds,assumed',
  ...rep.rows.map((r) => [r.address, r.owedQuai, r.redeemableQuai, r.lockedQuai, r.nextUnlockBlock ?? '', r.rounds.length, r.unresolvedRounds.length, r.sharesOnlyRounds, r.assumed].join(','))].join('\n');

export function renderText(rep, { chain = true } = {}) {
  const out = [`Quai payout list (READ-ONLY, nothing is sent). Chain tip ${rep.tip}. Rewards found on-chain: total ${rep.rewardTotalQuai} QUAI, pool fee kept ${rep.poolKeepsQuai} QUAI.`, ''];
  out.push('ADDRESS'.padEnd(44) + 'OWED QUAI'.padStart(16) + 'REDEEMABLE'.padStart(16) + 'LOCKED'.padStart(16) + '  NEXT UNLOCK BLOCK');
  for (const r of rep.rows) out.push(r.address.padEnd(44) + r.owedQuai.padStart(16) + r.redeemableQuai.padStart(16) + r.lockedQuai.padStart(16) + `  ${r.nextUnlockBlock ?? '-'}${r.assumed ? '  (ASSUMED reward)' : ''}${r.sharesOnlyRounds ? `  +${r.sharesOnlyRounds} rounds without an on-chain reward yet` : ''}`);
  if (!rep.rows.length) out.push('(no rounds recorded yet)');
  if (rep.unresolved.length) {
    const states = [...new Set(rep.unresolved.map((u) => u.state))];
    out.push('', `${rep.unresolved.length} round(s) have no plain EOA reward in this list (${states.join(', ')}). Pending ones resolve after a few blocks; "unscanned" rounds hit maxBlocks and continue on re-run; "not-found" rounds were accepted by the node but no coinbase ETX carries their hash within the look-ahead: do not pay those until you understand why.`);
    for (const w of rep.unresolved.filter((u) => u.state === 'wrong-payee')) {
      out.push(`WARNING [wrong-payee]: round ${w.id} (${w.hash}) paid ${w.paidTo} instead of pool wallet ${w.expectedCoinbase} — DO NOT PAY from float; check your quaiRpc!`);
    }
    for (const c of rep.unresolved.filter((u) => u.state === 'locked-in-contract')) {
      out.push(`NOTE [locked-in-contract]: round ${c.id} (${c.creditedQuai} QUAI with lock=${c.lock}) is locked under contract ${c.contract} — settle/claim via the contract, not plain EOA coinbase redemption.`);
    }
  }
  if (!chain) out.push('Shares-only mode (--no-chain): the numbers above are fractions of rounds, not QUAI.');
  out.push('', 'Locked = the reward exists on-chain but the protocol only releases it after the lockup (lockup byte 0: 241,920 blocks after the block carrying the reward). Pay only what is redeemable, or pay from your own float and use --mark-paid --include-locked.');
  return out.join('\n');
}

/** Append local paid markers for the addresses at or above the minimum. Returns the markers written. Only redeemable rounds unless includeLocked. */
export function markPaid({ rep, dir, includeLocked = false, tx = null, minWei = 0n }) {
  const log = new JsonlLedger(dir, 'paid', { syncMs: 0 }); const written = [];
  for (const r of rep.rows) {
    if (r.owedWei < minWei) continue;
    for (const x of r._open) {
      if (x.paid || (!includeLocked && !x.redeemable)) continue;
      written.push(log.append({ k: 'paid', round: x.id, address: r.address, wei: x.wei.toString(), tx }, { sync: true }));
    }
  }
  log.close(); return written;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2), flag = (n) => argv.includes(`--${n}`), opt = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
  const dir = opt('dir', homeDir()), chain = !flag('no-chain'), lookahead = Number(opt('lookahead', 32));
  const { rounds, skipped } = loadRounds(dir);
  const paid = loadPaid(dir);
  if (skipped) console.error(`note: ${skipped} unreadable ledger line(s) skipped (a torn last line after a crash is normal)`);
  let found = new Map(), tip = 0;
  if (chain && rounds.length) {
    const client = new QuaiClient({ rpc: (opt('rpc') || DEFAULTS.quaiRpc).split(',') });
    ({ found, tip } = await findRewards({ rounds, call: (m, p) => client.call(m, p), lookahead, paid, dir, includeAll: flag('all'), log: (m) => console.error(m) }));
  }
  const minWei = parseQuai(opt('min', '0'));
  const rep = buildReport({ rounds, found, tip, paid, includeAll: flag('all'), assumeRewardWei: opt('assume-reward') ? parseQuai(opt('assume-reward')) : null, minWei, lookahead, chain });
  const strip = ({ _open, owedWei, ...r }) => r;
  console.log(flag('csv') ? toCsv(rep) : flag('json') ? JSON.stringify({ ...rep, rows: rep.rows.map(strip), note: 'Read-only list. Nothing was signed or sent.' }, null, 1) : renderText(rep, { chain }));
  if (flag('mark-paid')) { const w = markPaid({ rep, dir, includeLocked: flag('include-locked'), tx: opt('tx'), minWei }); console.error(`marked ${w.length} (round, address) pair(s) paid in ${join(dir, 'paid.jsonl')} (local file only)`); }
}
