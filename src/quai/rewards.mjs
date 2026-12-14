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

/** Quai-ledger coinbase ETX of a workshare: input = lockup byte + 32-byte workshare hash (core/worker.go: `1+common.HashLength`). */
export function parseCoinbaseEtx(etx) {
  const inp = String(etx?.input || '').replace(/^0x/, '');
  if (inp.length !== 2 * 33) return null;
  return { lock: parseInt(inp.slice(0, 2), 16), hash: '0x' + inp.slice(2), to: etx.to, value: BigInt(etx.value) };
}
