// Liquid Mining Tranches (LMT / UnlockDesk) accounting and Stratum credential parsing for hartii-miner.
// Pure BigInt wei maths aligned 1:1 with UnlockDesk.sol and src/editorial/unlock/unlockMath.js.
import { lockupBonusPct, LOCKUP_BLOCKS } from '../quai/rewards.mjs';

export const BPS = 10000n;
export const WEI = 10n ** 18n;
export const MAX_AUTO_FLOOR_BPS = 3000;
export const DEFAULT_EPOCH_BLOCKS = 50000;
export const BLOCK_SECONDS_EST = 5;

export const LOCK_MONTHS = Object.freeze({ 0: 0, 1: 3, 2: 6, 3: 12 });

/**
 * Lock bonus in bps for a reward minted at `mintHeight` with lock byte `lockByte`. go-quai has two lock paths
 * (core/state_processor.go, main, read 2026-12-15):
 *  - contract layout (rewards locked under a lockup contract such as UnlockDesk, node flag
 *    --node.lockup-contract-address): CalculateCoinbaseValueWithLockup(value, lockByte, block.Number) runs at the
 *    MINT block before vm.AddNewLock, so the bonus is fixed when the reward is mined (+20.05% for a 12-month lock at
 *    block 11.62M) and cannot decay afterwards. This is the default here, because LMT tranches live on a desk.
 *  - plain lock (no contract): RedeemLockedQuai applies the multiple at the REDEEM height (mint + lock depth), so a
 *    reward locked at 11.62M pays +2.60% / +6.86% / +14.20%. Pass { contractLayout: false } for that.
 */
export function lockBonusBps(lockByte, mintHeight, { contractLayout = true } = {}) {
  if (!(lockByte >= 1 && lockByte <= 3)) return 0;
  const h = Number(mintHeight);
  if (!Number.isFinite(h) || h < 0) throw new Error('lockBonusBps needs the mint block height');
  const at = contractLayout ? h : h + LOCKUP_BLOCKS[lockByte];
  return Math.max(0, Math.floor(lockupBonusPct(lockByte, at) * 100));
}

/** Wall-clock days a lock lasts: LockupByteToBlockDepth assumes 5 s blocks; real blocks were ~6.2-6.4 s on 2026-12-14. */
export function lockDays(lockByte, blockSeconds = 6.4) {
  if (!(lockByte >= 1 && lockByte <= 3)) return 0;
  return +((LOCKUP_BLOCKS[lockByte] * blockSeconds) / 86400).toFixed(1);
}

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
export function breakEvenDiscountBps(lockByte, mintHeight, opts) {
  const b = BigInt(lockBonusBps(lockByte, mintHeight, opts));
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
export function lockedFaceWei(baseWei, lockByte, mintHeight, opts) {
  const base = BigInt(baseWei);
  const b = BigInt(lockBonusBps(lockByte, mintHeight, opts));
  if (base < 0n) throw new Error('baseWei must be non-negative');
  return (base * (BPS + b)) / BPS;
}

/** Instant cash value per 1,000 QUAI base reward under `lockByte` and market `discountBps`. */
export function instantCashPer1000Quai(lockByte, discountBps, mintHeight, opts) {
  const b = BigInt(lockBonusBps(lockByte, mintHeight, opts));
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
  /**
   * appliedLockByte: the lock byte the work the pool hands out ACTUALLY carries. The public quai_getBlockTemplate
   * builds lock-0 work (GetPendingHeader(powId, coinbase, []byte{}, 0)), so it is 0 unless quaiRpc is your own
   * go-quai node started with --node.coinbase-lockup N (config nodeLockByte). A worker asking for lock=3 on lock-0
   * work gets NO bonus; the book records the request but never counts a bonus that is not applied.
   */
  constructor({ deskAddress = null, epochBlocks = DEFAULT_EPOCH_BLOCKS, appliedLockByte = 0, maxTranches = 4096, contractLayout = null } = {}) {
    this.appliedLockByte = Number(appliedLockByte) || 0;
    this.deskAddress = deskAddress;
    this.contractLayout = contractLayout == null ? Boolean(deskAddress) : Boolean(contractLayout);
    this.epochBlocks = Math.max(1, Number(epochBlocks) || DEFAULT_EPOCH_BLOCKS);
    this.maxTranches = Math.max(1, Math.floor(Number(maxTranches) || 4096));
    this.tranches = new Map(); // key: `${miner}|${lockByte}|${epoch}`
  }

  recordWork({ miner, lockByte = 0, autoSellFloorBps = 0, height = 0, diff = 0, baseRewardWei = 0n, quaiAccepted = false }) {
    if (!miner || lockByte < 1 || lockByte > 3) return null;
    const opts = { contractLayout: this.contractLayout };
    const epoch = epochForBlock(height, this.epochBlocks);
    const key = `${miner}|${lockByte}|${epoch}`;
    let entry = this.tranches.get(key);
    if (!entry) {
      while (this.tranches.size >= this.maxTranches) {
        const oldest = this.tranches.keys().next().value;
        if (oldest === undefined) break;
        this.tranches.delete(oldest);
      }
      entry = {
        id: key,
        miner,
        lockByte,
        lockMonths: LOCK_MONTHS[lockByte],
        lockDays: lockDays(lockByte),
        mintHeight: Number(height) || 0,
        bonusApplies: lockByte === this.appliedLockByte,
        bonusBps: lockByte === this.appliedLockByte ? lockBonusBps(lockByte, height, opts) : 0,
        requestedBonusBps: lockBonusBps(lockByte, height, opts),
        epoch,
        autoSellFloorBps,
        shares: 0,
        acceptedDiff: 0,
        networkHits: 0,
        estimatedBaseWei: 0n,
        estimatedFaceWei: 0n,
        breakEvenDiscountBps: lockByte === this.appliedLockByte ? breakEvenDiscountBps(lockByte, height, opts) : 0,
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
      entry.estimatedFaceWei = entry.bonusApplies ? lockedFaceWei(entry.estimatedBaseWei, lockByte, entry.mintHeight, opts) : entry.estimatedBaseWei;
      entry.floorCashWei = discountPriceWei(entry.estimatedFaceWei, entry.autoSellFloorBps || 0);
    }
    entry.updatedAt = Date.now();
    return entry;
  }

  summary(sessions = [], height = 0) {
    const opts = { contractLayout: this.contractLayout };
    const lockedWorkers = [];
    for (const s of sessions) {
      if (s.authorized && (s.lockByte ?? 0) > 0) {
        const applies = s.lockByte === this.appliedLockByte;
        const bonus = applies ? lockBonusBps(s.lockByte, height, opts) : 0;
        const be = applies ? breakEvenDiscountBps(s.lockByte, height, opts) : 0;
        lockedWorkers.push({
          worker: s.worker,
          address: s.address,
          lockByte: s.lockByte,
          lockMonths: LOCK_MONTHS[s.lockByte],
          lockDays: lockDays(s.lockByte),
          bonusApplies: applies,
          bonusBps: bonus,
          requestedBonusBps: lockBonusBps(s.lockByte, height, opts),
          autoSellFloorBps: s.autoSellFloorBps ?? 0,
          breakEvenDiscountBps: be,
          profitableInstant: applies && (s.autoSellFloorBps ?? 0) <= be,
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
      layout: this.contractLayout ? 'desk' : 'plain',
      appliedLockByte: this.appliedLockByte,
      deskAddress: this.deskAddress,
      epochBlocks: this.epochBlocks,
      activeLockedWorkers: lockedWorkers.length,
      lockedWorkers,
      trancheCount: tranches.length,
      tranches,
    };
  }
}
