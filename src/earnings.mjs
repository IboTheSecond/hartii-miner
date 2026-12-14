// Read-only earnings estimate per lane, from the hashrate the pool measures and the live chain targets.
// Prices come from a public read-only endpoint (CoinGecko simple/price). Nothing is sent about the user. An estimate is not a promise:
// real income is lumpy (a workshare is a lottery ticket) and the per-workshare reward is read from the latest block, it can change.
import { HATHOR_MINER_SHARE_PERCENT } from './constants.mjs';

export const targetToHashes = (hex) => (hex ? Number((1n << 256n) * 1_000_000n / BigInt('0x' + hex)) / 1e6 : null);
const DAY = 86400;

export class PriceFeed {
  constructor({ fetchImpl = globalThis.fetch, ttlMs = 5 * 60_000, now = () => Date.now(), url = 'https://api.coingecko.com/api/v3/simple/price?ids=quai-network,hathor&vs_currencies=eur,usd' } = {}) {
    Object.assign(this, { fetchImpl, ttlMs, now, url }); this.cache = null; this.inflight = null;
  }
  /** @returns {{quaiEur:number|null, htrEur:number|null, quaiUsd:number|null, at:number}|null} the cached value; refreshes in the background when older than ttl */
  peek() { if (!this.cache || this.now() - this.cache.at > this.ttlMs) this.refresh().catch(() => {}); return this.cache; }
  async refresh() {
    this.inflight ??= (async () => {
      try {
        const r = await this.fetchImpl(this.url, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error(`price HTTP ${r.status}`);
        const j = await r.json();
        this.cache = { at: this.now(), quaiEur: j['quai-network']?.eur ?? null, quaiUsd: j['quai-network']?.usd ?? null, htrEur: j.hathor?.eur ?? null };
      } finally { this.inflight = null; }
    })();
    return this.inflight;
  }
}

/** Reward of one accepted workshare in QUAI, read from the newest block's workshare ETXs (null when it cannot be read). */
export async function fetchWorkshareReward(quai) {
  const blk = await quai.call('quai_getBlockByNumber', ['latest', true]);
  const v = (blk?.outboundEtxs || []).filter((e) => e.etxType === '0x1').map((e) => Number(BigInt(e.value)) / 1e18).filter((x) => x > 0);
  return v.length ? Math.max(...v) : null;
}

/**
 * snap: MinerApp snapshot. Returns per-lane estimates in QUAI and EUR plus the measured loss rates.
 * Hathor: the miner gets HATHOR_MINER_SHARE_PERCENT of the HTR value, paid in QUAI by Hartii, only for blocks this miner's hash found.
 */
export function estimateEarnings(snap, { quaiEur = null, htrEur = null, workshareReward = null, hathorSharePct = HATHOR_MINER_SHARE_PERCENT } = {}) {
  const eur = (q) => (q != null && quaiEur ? q * quaiEur : null);
  const lane = (name, rate, targetHex) => {
    const hashes = targetToHashes(targetHex);
    if (!rate || !hashes || !workshareReward) return { lane: name, hashrate: rate || 0, hitsPerDay: null, quaiPerDay: null, eurPerDay: null };
    const hits = rate * DAY / hashes, q = hits * workshareReward;
    return { lane: name, hashrate: rate, hitsPerDay: hits, quaiPerDay: q, eurPerDay: eur(q) };
  };
  const lanes = [lane('SHA-256 (Quai workshares)', snap.shaHashrate, snap.lanes.quai.target), lane('Scrypt (Quai workshares)', snap.scryptHashrate, snap.lanes.quaiScrypt?.target), lane('KawPoW (Quai workshares)', snap.kawpowHashrate, snap.lanes.quaiKawpow?.target)];
  const htrDay = snap.est?.hathorHtrPerDay ?? null;
  let hathor = { lane: hathorSharePct >= 100 ? 'Hathor merge (paid to your own address)' : `Hathor merge (your ${hathorSharePct}% in QUAI)`, hashrate: snap.shaHashrate, htrPerDay: htrDay, quaiPerDay: null, eurPerDay: null };
  if (htrDay != null && htrEur) {
    const eurDay = htrDay * htrEur * hathorSharePct / 100;
    hathor = { ...hathor, eurPerDay: eurDay, quaiPerDay: quaiEur ? eurDay / quaiEur : null };
  }
  const all = [...lanes, hathor];
  const totalQuai = all.reduce((a, l) => a + (l.quaiPerDay || 0), 0), totalEur = all.reduce((a, l) => a + (l.eurPerDay || 0), 0);
  const sh = snap.shares, seen = sh.accepted + sh.rejected;
  const rejectPct = seen ? sh.rejected / seen * 100 : null;
  const submits = Object.values(snap.lanes).reduce((a, l) => ({ s: a.s + l.submitted, r: a.r + l.rejected }), { s: 0, r: 0 });
  return { lanes: all, totalQuaiPerDay: totalQuai, totalEurPerDay: totalEur, rejectPct, staleAcceptedPct: sh.accepted ? (sh.staleAccepted || 0) / sh.accepted * 100 : null,
    networkRejectPct: submits.s ? submits.r / submits.s * 100 : null, quaiEur, htrEur, workshareReward,
    note: 'Estimate from measured hashrate and live targets. A laptop will almost never meet a real target; ASIC and GPU rigs will. Not a promise.' };
}
