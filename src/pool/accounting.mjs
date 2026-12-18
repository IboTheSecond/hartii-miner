// PPLNS accounting ("pay per last N shares") for pool mode.
//
// Unit of work: one "workshare equivalent" = the expected work for the node to count one workshare on that lane, i.e. the
// number of hashes in 2^256 / (target + 1) of the template that was current for the share's job. A pool share of stratum
// difficulty d on a lane with hashesPerDiff hashes per difficulty-1 weighs  d * hashesPerDiff / hashesPerWorkshare.
// Normalising this way makes SHA-256 and Scrypt shares comparable: the node pays the same base reward per workshare on either lane
// (go-quai consensus/misc/rewards.go CalculateWorkShareRewardBase takes no algorithm argument).
//
// Window: when the node accepts a workshare (status 1 = counted workshare, 2 = block), the round is split between the newest
// shares whose weights add up to N workshare equivalents (default N = 2). The oldest share in the window counts partially so the
// window is exactly N. If fewer than N have ever been recorded, the whole history is the window.
//
// Why N = 2: the usual PPLNS convention is a window of about 2x the work needed to find one reward event (the window must be
// longer than one event or a miner who joins just before a find collects a full share of it; much longer and miners who leave
// early lose their last shares). It is a convention, not a derived optimum: tune with pplnsWindowWorkshares.
//
// Everything here is bookkeeping: nothing in this module signs or sends anything.
import { JsonlLedger, readLedger, readLedgerTail } from './ledger.mjs';
import { POOL_FEE_PERCENT } from '../constants.mjs';

export const PART_SCALE = 1e12; // integer resolution of a round's address parts

/** Hashes the node expects to need per workshare for a template target (hex string or BigInt): 2^256 / (target + 1). */
export const hashesPerWorkshare = (target) => {
  const t = typeof target === 'bigint' ? target : BigInt('0x' + target);
  return Number((1n << 256n) / (t + 1n));
};

export class PoolAccounting {
  constructor({ dir, feePercent = POOL_FEE_PERCENT, windowWorkshares = 2, poolAddress = null, ledgerOpts = {}, now = () => Date.now() } = {}) {
    if (!(feePercent >= 0 && feePercent < 100)) throw new Error('poolFeePercent must be 0 or more and below 100');
    if (!(windowWorkshares > 0)) throw new Error('pplnsWindowWorkshares must be positive');
    Object.assign(this, { dir, feePercent, windowWorkshares, poolAddress, now });
    this.sharesLog = new JsonlLedger(dir, 'shares', ledgerOpts);
    this.roundsLog = new JsonlLedger(dir, 'rounds', { ...ledgerOpts, syncMs: 0 });
    this.window = []; this.windowHead = 0; this.windowWeight = 0;
    this.miners = new Map(); // key -> { address, shares, weight, rejected, lastShare }
    this.roundHashes = new Set(); this.recentRounds = []; this.roundCount = 0; this.skippedLines = 0;
    this.#load();
  }

  get windowSize() { return this.window.length - this.windowHead; }

  #load() {
    let sum = 0;
    const tail = readLedgerTail(this.dir, 'shares', (_picked, r) => {
      if (r?.k === 'share') sum += r.wt || 0;
      return sum < this.windowWorkshares;
    });
    for (const r of tail) if (r.k === 'share') this.#push({ t: r.t, key: r.a.toLowerCase(), address: r.a, wt: r.wt });
    const { records, skipped } = readLedger(this.dir, 'rounds'); this.skippedLines = skipped;
    for (const r of records) if (r.k === 'round') { this.roundHashes.add(r.hash); this.roundCount++; this.recentRounds.push(r); if (this.recentRounds.length > 50) this.recentRounds.shift(); }
  }

  #push(s) {
    this.window.push(s); this.windowWeight += s.wt;
    while (this.window.length - this.windowHead > 1 && this.windowWeight - this.window[this.windowHead].wt >= this.windowWorkshares) {
      this.windowWeight -= this.window[this.windowHead].wt;
      this.window[this.windowHead++] = null;
    }
    if (this.windowHead >= 4096 && this.windowHead * 2 >= this.window.length) {
      this.window = this.window.slice(this.windowHead);
      this.windowHead = 0;
    }
  }

  /** Record an accepted pool share. weight in workshare equivalents (see top of file). */
  recordShare({ lane, address, worker, diff, weight, jobId = null }) {
    if (!(weight > 0)) return null;
    const t = this.now(), key = address.toLowerCase();
    this.sharesLog.append({ k: 'share', t, lane, a: address, w: worker, d: diff, wt: weight, j: jobId });
    this.#push({ t, key, address, wt: weight });
    const m = this.miners.get(key) || { address, shares: 0, weight: 0, rejected: 0, lastShare: 0 };
    m.shares++; m.weight += weight; m.lastShare = t; this.miners.set(key, m);
    return key;
  }

  recordReject(address) { const key = address.toLowerCase(); const m = this.miners.get(key) || { address, shares: 0, weight: 0, rejected: 0, lastShare: 0 }; m.rejected++; this.miners.set(key, m); }

  /** Split of one reward event over the current window: { parts: {address: integer}, total: integer, shares, weight }. */
  split() {
    const parts = {}; let acc = 0, n = 0;
    for (let i = this.window.length - 1; i >= this.windowHead && acc < this.windowWorkshares; i--) {
      const s = this.window[i], take = Math.min(s.wt, this.windowWorkshares - acc);
      parts[s.address] = (parts[s.address] || 0) + take; acc += take; n++;
    }
    const out = {}; let total = 0;
    for (const [a, v] of Object.entries(parts)) { const p = Math.round(v * PART_SCALE); if (p > 0) { out[a] = p; total += p; } }
    if (total === 0 && acc > 0) {
      for (const [a, v] of Object.entries(parts)) { const p = Math.round((v / acc) * PART_SCALE); if (p > 0) { out[a] = p; total += p; } }
    }
    return { parts: out, total, shares: n, weight: acc };
  }

  /**
   * Record a reward event the node accepted. Only status 1 (counted workshare) and 2 (block) are rounds; anything else, a missing
   * hash, or a hash already recorded is ignored (returns null). The record is fsynced before this returns.
   */
  recordRound({ lane, hash, status, height = null, endpoint = null }) {
    if (!hash || (status !== 1 && status !== 2) || this.roundHashes.has(hash)) return null;
    const sp = this.split();
    const rec = this.roundsLog.append({ k: 'round', v: 1, id: `${this.now().toString(36)}-${hash.slice(2, 10)}`, t: this.now(), lane, hash, status, height, endpoint, coinbase: this.poolAddress, feePercent: this.feePercent,
      windowWorkshares: this.windowWorkshares, windowShares: sp.shares, windowWeight: sp.weight, total: sp.total, parts: sp.parts }, { sync: true });
    this.roundHashes.add(hash); this.roundCount++; this.recentRounds.push(rec); if (this.recentRounds.length > 50) this.recentRounds.shift();
    return rec;
  }

  snapshot() {
    const sp = this.split();
    const window = Object.entries(sp.parts).map(([address, p]) => ({ address, pct: +(p / sp.total * 100).toFixed(3) })).sort((a, b) => b.pct - a.pct);
    return { feePercent: this.feePercent, windowWorkshares: this.windowWorkshares, windowWeight: +this.windowWeight.toFixed(6), windowShares: this.windowSize, window,
      miners: [...this.miners.values()].map((m) => ({ ...m, weight: +m.weight.toFixed(6) })), rounds: this.roundCount, recentRounds: this.recentRounds.slice(-10).map(({ id, t, lane, hash, status, height, windowShares }) => ({ id, t, lane, hash, status, height, windowShares })) };
  }

  close() { this.sharesLog.close(); this.roundsLog.close(); }
}
