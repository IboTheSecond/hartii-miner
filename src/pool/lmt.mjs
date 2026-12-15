// Liquid Mining Tranches (LMT / UnlockDesk) accounting and Stratum credential parsing for hartii-miner.
// Pure BigInt wei maths aligned 1:1 with UnlockDesk.sol and src/editorial/unlock/unlockMath.js.

export const BPS = 10000n;
export const WEI = 10n ** 18n;
export const MAX_AUTO_FLOOR_BPS = 3000;
export const DEFAULT_EPOCH_BLOCKS = 50000;
export const BLOCK_SECONDS_EST = 5;

export const LOCK_MONTHS = Object.freeze({ 0: 0, 1: 3, 2: 6, 3: 12 });
export const LOCK_BONUS_BPS = Object.freeze({ 0: 0, 1: 288, 2: 823, 3: 2058 });

/**
 * Parse Stratum password flags for difficulty (`d=`), LMT lock tier (`lock=0..3` or `3m/6m/12m`),
 * and optional UnlockDesk auto-sell floor (`floor=<bps>`).
 */
export function parsePasswordOptions(pw) {
  const s = typeof pw === 'string' ? pw.slice(0, 192) : '';
  const dm = /(?:^|[,;\s])d=([0-9.]+(?:e-?\d+)?)/i.exec(s);
  const dVal = dm ? Number(dm[1]) : NaN;
  const diff = Number.isFinite(dVal) && dVal > 0 ? dVal : null;

  const lm = /(?:^|[,;\s])lock=(0|1|2|3|3m|6m|12m)\b/i.exec(s);
  let lockByte = 0;
  if (lm) {
    const raw = lm[1].toLowerCase();
    lockByte = raw === '3m' ? 1 : raw === '6m' ? 2 : raw === '12m' ? 3 : Number(raw);
  }

  const fm = /(?:^|[,;\s])floor=(\d{1,5})\b/i.exec(s);
  const floorRaw = fm ? Number(fm[1]) : 0;
  const autoSellFloorBps = Number.isInteger(floorRaw) && floorRaw >= 0
    ? Math.min(MAX_AUTO_FLOOR_BPS, floorRaw)
    : 0;

  return { diff, lockByte, autoSellFloorBps };
}

/** Max discount (bps) at which selling a locked tranche now breaks even against unlocked mining. */
export function breakEvenDiscountBps(lockByte) {
  const b = BigInt(LOCK_BONUS_BPS[lockByte] ?? 0);
  if (b <= 0n) return 0;
  return Number((b * BPS) / (BPS + b));
}

/** Price (wei) paid immediately when selling `faceWei` at `discountBps`, floored like UnlockDesk.sol. */
export function discountPriceWei(faceWei, discountBps) {
  const face = BigInt(faceWei);
  const d = BigInt(discountBps);
  if (face < 0n || d < 0n || d >= BPS) throw new Error('invalid faceWei or discountBps');
  return (face * (BPS - d)) / BPS;
}

/** Total locked face value (wei) = baseWei * (10000 + bonusBps) / 10000. */
export function lockedFaceWei(baseWei, lockByte) {
  const base = BigInt(baseWei);
  const b = BigInt(LOCK_BONUS_BPS[lockByte] ?? 0);
  if (base < 0n) throw new Error('baseWei must be non-negative');
  return (base * (BPS + b)) / BPS;
}

/** Instant cash value per 1,000 QUAI base reward under `lockByte` and market `discountBps`. */
export function instantCashPer1000Quai(lockByte, discountBps) {
  const b = BigInt(LOCK_BONUS_BPS[lockByte] ?? 0);
  const d = BigInt(discountBps);
  if (d < 0n || d >= BPS) throw new Error('invalid discountBps');
  return (1000n * WEI * (BPS + b) * (BPS - d)) / (BPS * BPS);
}

/** Epoch index matching UnlockDesk.currentEpoch(): floor(blockHeight / epochBlocks) + 1. */
export function epochForBlock(height, epochBlocks = DEFAULT_EPOCH_BLOCKS) {
  const h = Math.max(0, Math.floor(Number(height) || 0));
  const eb = Math.max(1, Math.floor(Number(epochBlocks) || DEFAULT_EPOCH_BLOCKS));
  return Math.floor(h / eb) + 1;
}

/** Tracks live worker LMT preferences and accumulates UnlockDesk-ready epoch tranches. */
export class LmtTrancheBook {
  constructor({ deskAddress = null, epochBlocks = DEFAULT_EPOCH_BLOCKS } = {}) {
    this.deskAddress = deskAddress;
    this.epochBlocks = Math.max(1, Number(epochBlocks) || DEFAULT_EPOCH_BLOCKS);
    this.tranches = new Map(); // key: `${miner}|${lockByte}|${epoch}`
  }

  recordWork({ miner, lockByte = 0, autoSellFloorBps = 0, height = 0, diff = 0, baseRewardWei = 0n, quaiAccepted = false }) {
    if (!miner || lockByte < 1 || lockByte > 3) return null;
    const epoch = epochForBlock(height, this.epochBlocks);
    const key = `${miner}|${lockByte}|${epoch}`;
    let entry = this.tranches.get(key);
    if (!entry) {
      entry = {
        id: key,
        miner,
        lockByte,
        lockMonths: LOCK_MONTHS[lockByte],
        bonusBps: LOCK_BONUS_BPS[lockByte],
        epoch,
        autoSellFloorBps,
        shares: 0,
        acceptedDiff: 0,
        networkHits: 0,
        estimatedBaseWei: 0n,
        estimatedFaceWei: 0n,
        breakEvenDiscountBps: breakEvenDiscountBps(lockByte),
        floorCashWei: 0n,
        deskAddress: this.deskAddress,
        updatedAt: Date.now(),
      };
      this.tranches.set(key, entry);
    }
    entry.shares += 1;
    entry.acceptedDiff += Number(diff) || 0;
    if (quaiAccepted) entry.networkHits += 1;
    if (autoSellFloorBps > 0) entry.autoSellFloorBps = autoSellFloorBps;
    if (baseRewardWei > 0n) {
      entry.estimatedBaseWei += BigInt(baseRewardWei);
      entry.estimatedFaceWei = lockedFaceWei(entry.estimatedBaseWei, lockByte);
      entry.floorCashWei = discountPriceWei(entry.estimatedFaceWei, entry.autoSellFloorBps || 0);
    }
    entry.updatedAt = Date.now();
    return entry;
  }

  summary(sessions = []) {
    const lockedWorkers = [];
    for (const s of sessions) {
      if (s.authorized && (s.lockByte ?? 0) > 0) {
        lockedWorkers.push({
          worker: s.worker,
          address: s.address,
          lockByte: s.lockByte,
          lockMonths: LOCK_MONTHS[s.lockByte],
          bonusBps: LOCK_BONUS_BPS[s.lockByte],
          autoSellFloorBps: s.autoSellFloorBps ?? 0,
          breakEvenDiscountBps: breakEvenDiscountBps(s.lockByte),
          profitableInstant: (s.autoSellFloorBps ?? 0) <= breakEvenDiscountBps(s.lockByte),
        });
      }
    }
    const tranches = [...this.tranches.values()].map((t) => ({
      ...t,
      estimatedBaseWei: t.estimatedBaseWei.toString(),
      estimatedFaceWei: t.estimatedFaceWei.toString(),
      floorCashWei: t.floorCashWei.toString(),
    }));
    return {
      enabled: true,
      deskAddress: this.deskAddress,
      epochBlocks: this.epochBlocks,
      activeLockedWorkers: lockedWorkers.length,
      lockedWorkers,
      trancheCount: tranches.length,
      tranches,
    };
  }
}
