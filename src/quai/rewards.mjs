// Quai workshare reward rules, mirrored from go-quai (main branch, read 2026-12-14). Pure functions, no network.
// Sources: params/protocol_params.go, core/headerchain.go, core/state_processor.go, core/worker.go, consensus/misc/rewards.go.

/** Blocks per day the protocol constants assume (86400 / DurationLimit 5 s). Real blocks are slower: ~6.0 s measured live 2026-12-14. */
export const BLOCKS_PER_DAY = 17280;
export const BLOCKS_PER_YEAR = 365 * BLOCKS_PER_DAY;
/** params.LockupByteToBlockDepth: lockup byte 0..3 -> blocks until a coinbase reward is redeemed (2 weeks, 3, 6, 12 months). */
export const LOCKUP_BLOCKS = [2 * 7 * BLOCKS_PER_DAY, 3 * 30 * BLOCKS_PER_DAY, 6 * 30 * BLOCKS_PER_DAY, BLOCKS_PER_YEAR];
/** params.LockupByteToRewardsMultiple: [first-year multiple, terminal multiple] / 100000, bytes 1..3 (byte 0 = no bonus). */
const MULT = [[0, 0], [103500, 100218], [110000, 100625], [125000, 101562]];

/** params.CalculateLockupByteRewardsMultiple (integer arithmetic exactly as in go-quai): the multiple / 100000 at a block height. */
export function lockupMultiple(lock, blockNumber) {
  if (!(lock >= 1 && lock <= 3)) return 100000;
  const [first, last] = MULT[lock];
  const year = Math.floor(blockNumber / BLOCKS_PER_YEAR);
  if (year === 0) return first;
  if (year > 4) return last;
  const a = BigInt(last - first), b = BigInt(4 * BLOCKS_PER_YEAR), x = BigInt(blockNumber - BLOCKS_PER_YEAR), c = BigInt(first);
  return Number((a * x + b * c) / b); // BigInt division truncates toward zero, like Go's int64 division
}

/** params.CalculateCoinbaseValueWithLockup: no bonus for byte 0 or before block 2 * BlocksPerMonth (30 days), else value * multiple / 100000. */
export function lockupBonusPct(lock, blockNumber) {
  if (!lock || blockNumber < 2 * 30 * BLOCKS_PER_DAY) return 0;
  return +((lockupMultiple(lock, blockNumber) - 100000) / 1000).toFixed(3);
}

/**
 * Exact wei credited by go-quai for a coinbase ETX of `value` wei with `lock` (0..3) emitted/processed at `blockNumber`.
 * - Plain lock (no contract): RedeemLockedQuai applies CalculateCoinbaseValueWithLockup at the redeem block (blockNumber + LOCKUP_BLOCKS[lock]).
 * - Contract lock (--node.lockup-contract-address): state_processor.go applies CalculateCoinbaseValueWithLockup at the mint/processing block before vm.AddNewLock.
 */
export function creditedCoinbaseWei(value, lock, blockNumber, { contract = false } = {}) {
  const v = BigInt(value);
  if (!(lock >= 1 && lock <= 3)) return v;
  const atBlock = contract ? Number(blockNumber) : Number(blockNumber) + LOCKUP_BLOCKS[lock];
  if (!Number.isFinite(atBlock) || atBlock < 2 * 30 * BLOCKS_PER_DAY) return v;
  return (v * BigInt(lockupMultiple(lock, atBlock))) / 100000n;
}

/**
 * core/headerchain.go CalculateTimeDiscountedShareReward (after InclusionDepthChangeBlock): the reward of a share is scaled by a factor
 * that depends on  age = share header time (ntime) - signature time in the template coinbase:
 *   age <= 3 s: 100%;  age >= live: 70% (UnlivelySharePenalty 70 / divisor 100);  linear in between.
 * live = 30 s for SHA-256 (NewShareLivenessTimeForSha), 18 s for Scrypt (ShareLivenessTime).
 */
export function timeFactor({ algo, ntime, signatureTime }) {
  const live = algo === 'scrypt' ? 18 : 30, floor = 3;
  let age = (ntime >>> 0) - (signatureTime >>> 0);
  if (age > live) age = live; if (age < floor) age = floor;
  const range = live - floor, distance = live - age;
  return (70 * range + 30 * distance) / (100 * range);
}

/**
 * Quai-ledger coinbase ETX of a workshare (core/worker.go & core/state_processor.go):
 *  - 33 bytes: lock(1) + workshareHash(32)                                     (plain lock)
 *  - 53 bytes: lock(1) + contractAddr(20) + workshareHash(32)                  (contract lock, e.g. UnlockDesk)
 *  - 73 bytes: lock(1) + contractAddr(20) + delegateAddr(20) + workshareHash(32) (delegated contract lock)
 */
export function parseCoinbaseEtx(etx) {
  const inp = String(etx?.input || '').replace(/^0x/i, '');
  if (![66, 106, 146].includes(inp.length) || !/^[0-9a-fA-F]+$/.test(inp)) return null;
  const lock = parseInt(inp.slice(0, 2), 16);
  const contract = inp.length >= 106 ? '0x' + inp.slice(2, 42) : null;
  const delegate = inp.length === 146 ? '0x' + inp.slice(42, 82) : null;
  return { lock, hash: '0x' + inp.slice(-64), to: etx.to, value: BigInt(etx.value), contract, delegate };
}
