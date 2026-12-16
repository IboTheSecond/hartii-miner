// Quai coinbase ledger advisor & UnlockDesk on-chain burn-guard.
// Aligned with go-quai core/state_processor.go & params/protocol_params.go (audited 2026-12-15/16).
import { checkQuaiAddress } from '../address.mjs';
import { BPS, WEI, lockBonusBps, lockedFaceWei, discountPriceWei, breakEvenDiscountBps } from '../pool/lmt.mjs';

export const COINBASE_MATURITY_BLOCKS = 216_000;      // ~16.0 days at 6.4 s blocks
export const CONVERSION_LOCK_BLOCKS = 262_800;        // ~19.5 days at 6.4 s blocks (go-quai ConversionLockPeriod)
export const MIN_CONVERSION_SLIP_BPS = 20;            // 0.20% minimum protocol conversion slip
export const MAX_CONVERSION_SLIP_BPS = 9000;          // 90% protocol cubic slip cap
export const TRANCHE_LIFECYCLE_GAS = 780_000n;        // mintFromPool + buy/fillBid + claimMatured (~780k gas total)
export const MIN_GAS_EFFICIENT_FACE_QUAI = 1000;      // minimum face QUAI on Cyprus-1 (~34k-40.5k gwei baseFee)

/**
 * Verifies that an UnlockDesk address is a valid Quai EVM contract address AND has deployed bytecode on-chain.
 * CRITICAL SAFETY GUARD: in go-quai, setting `--node.lockup-contract-address` to an EOA or undeployed address
 * with empty (`0x`) code silently BURNS locked coinbase rewards instead of crediting them.
 */
export async function verifyUnlockDeskCode(quai, deskAddress) {
  const addr = checkQuaiAddress(deskAddress);
  if (!addr.ok) {
    return {
      ok: false,
      reason: `invalid Quai contract address (${addr.reason})${addr.suggestion ? `; use ${addr.suggestion}` : ''}`,
      codeBytes: 0,
    };
  }
  // Qi-ledger bit check: second byte must have bit 7 == 0 (0x00..0x007f on Cyprus-1)
  const secondByte = parseInt(addr.address.slice(4, 6), 16);
  if (secondByte > 0x7f) {
    return {
      ok: false,
      reason: `${addr.address} is on the Qi UTXO ledger (byte[1] > 0x7f); UnlockDesk must be a Quai EVM contract`,
      codeBytes: 0,
    };
  }
  try {
    const code = await quai.call('quai_getCode', [addr.address, 'latest']);
    const hex = typeof code === 'string' ? code.replace(/^0x/i, '') : '';
    const codeBytes = Math.floor(hex.length / 2);
    if (codeBytes === 0) {
      return {
        ok: false,
        reason: `${addr.address} has NO deployed bytecode on Cyprus-1 (quai_getCode = 0x). NEVER point go-quai --node.lockup-contract-address at an empty address or coinbase rewards will burn`,
        codeBytes: 0,
      };
    }
    return { ok: true, address: addr.address, codeBytes };
  } catch (e) {
    return { ok: false, reason: `could not verify bytecode via quai_getCode: ${e.message}`, codeBytes: 0 };
  }
}

/**
 * Computes Cyprus-1 lifecycle gas cost and net instant-sell yield for an UnlockDesk LMT tranche.
 */
export function evaluateTrancheGasEfficiency({
  baseQuai = 1000,
  lockByte = 3,
  mintHeight = 11_621_711,
  discountBps = 700,
  gasPriceGwei = 40_500,
} = {}) {
  const baseWei = BigInt(Math.round(Number(baseQuai) * 1e6)) * (WEI / 1_000_000n);
  const faceWei = lockedFaceWei(baseWei, lockByte, mintHeight);
  const grossCashWei = discountPriceWei(faceWei, discountBps);
  const gasPriceWei = BigInt(Math.round(Number(gasPriceGwei))) * 1_000_000_000n;
  const lifecycleGasWei = TRANCHE_LIFECYCLE_GAS * gasPriceWei;
  const netCashWei = grossCashWei > lifecycleGasWei ? grossCashWei - lifecycleGasWei : 0n;
  const netGainVsUnlockedBps = baseWei > 0n
    ? Number(((netCashWei - baseWei) * BPS) / baseWei)
    : 0;
  const faceQuai = Number(faceWei) / 1e18;
  return {
    baseQuai: Number(baseWei) / 1e18,
    faceQuai: +faceQuai.toFixed(4),
    grossCashQuai: +(Number(grossCashWei) / 1e18).toFixed(4),
    lifecycleGasQuai: +(Number(lifecycleGasWei) / 1e18).toFixed(4),
    netCashQuai: +(Number(netCashWei) / 1e18).toFixed(4),
    netGainVsUnlockedBps,
    gasEfficient: faceQuai >= MIN_GAS_EFFICIENT_FACE_QUAI && netGainVsUnlockedBps > 0,
    warning: faceQuai < MIN_GAS_EFFICIENT_FACE_QUAI
      ? `tranche face (${faceQuai.toFixed(1)} QUAI) is below the ${MIN_GAS_EFFICIENT_FACE_QUAI} QUAI gas-efficiency floor (~${(Number(lifecycleGasWei) / 1e18).toFixed(1)} QUAI lifecycle gas at ${gasPriceGwei} gwei)`
      : null,
  };
}

/**
 * Compares the 3 real Quai miner payout strategies per workshare / epoch batch:
 *  1) Direct unlocked QUAI (`lock=0`, 216k-block maturity)
 *  2) Direct Qi coinbase -> protocol `QiToQuai` conversion (whole-qit floor + cubic slip + 262.8k-block conversion hold)
 *  3) Lock-3 (12m) LMT instant-sell on `UnlockDesk` (+20.05% fixed mint bonus minus market discount & Cyprus-1 gas)
 */
export function evaluateLedgerChoice({
  workshareQuai = 6.24,
  workshareQiFloat = 0.033,         // raw Qi reward before whole-qit (0.001 Qi) floor truncation
  quaiPerQiExchange = 189.0,        // protocol QuaiPerQi exchange rate
  conversionFlowQuai = 100,         // size of conversion tx against cubic window
  cubicWindowQuai = 10_000,         // protocol cubic discount window
  mintHeight = 11_621_711,
  deskDiscountBps = 700,
  batchBaseQuai = 5000,
  gasPriceGwei = 40_500,
  blockSeconds = 6.4,
} = {}) {
  // 1. Unlocked QUAI baseline
  const unlockedQuaiPerShare = +Number(workshareQuai).toFixed(6);
  const maturityDays = +((COINBASE_MATURITY_BLOCKS * blockSeconds) / 86400).toFixed(1);

  // 2. Qi coinbase with go-quai whole-qit (1e-3 Qi) integer floor + cubic slip
  const wholeQit = Math.max(0, Math.floor(Number(workshareQiFloat) * 1000));
  const truncatedQi = wholeQit / 1000;
  const qitTruncationLossBps = workshareQiFloat > 0
    ? Math.round(((workshareQiFloat - truncatedQi) / workshareQiFloat) * 10_000)
    : 10_000;
  const ratio = cubicWindowQuai > 0 ? Math.max(0, conversionFlowQuai / cubicWindowQuai) : 0;
  const cubicSlipBps = Math.min(
    MAX_CONVERSION_SLIP_BPS,
    Math.max(MIN_CONVERSION_SLIP_BPS, Math.round((ratio ** 3) * 10_000)),
  );
  const grossConvertedQuai = truncatedQi * quaiPerQiExchange;
  const netQiConvertedQuaiPerShare = +(grossConvertedQuai * (10_000 - cubicSlipBps) / 10_000).toFixed(6);
  const qiVsQuaiBps = unlockedQuaiPerShare > 0
    ? Math.round(((netQiConvertedQuaiPerShare - unlockedQuaiPerShare) / unlockedQuaiPerShare) * 10_000)
    : 0;
  const qiTotalWaitDays = +(((COINBASE_MATURITY_BLOCKS + CONVERSION_LOCK_BLOCKS) * blockSeconds) / 86400).toFixed(1);

  // 3. Lock-3 LMT instant-sell on UnlockDesk (batched per epoch)
  const bonusBps = lockBonusBps(3, mintHeight, { contractLayout: true });
  const beDiscountBps = breakEvenDiscountBps(3, mintHeight, { contractLayout: true });
  const tranche = evaluateTrancheGasEfficiency({
    baseQuai: batchBaseQuai,
    lockByte: 3,
    mintHeight,
    discountBps: deskDiscountBps,
    gasPriceGwei,
  });
  const lmtNetQuaiPerShare = +(unlockedQuaiPerShare * (10_000 + tranche.netGainVsUnlockedBps) / 10_000).toFixed(6);

  let recommended = 'quai-unlocked';
  if (lmtNetQuaiPerShare > unlockedQuaiPerShare && lmtNetQuaiPerShare >= netQiConvertedQuaiPerShare) {
    recommended = 'lmt-lock3-instant';
  } else if (netQiConvertedQuaiPerShare > unlockedQuaiPerShare * 1.01) {
    recommended = 'qi-convert';
  }

  return {
    recommended,
    quaiUnlocked: {
      quaiPerShare: unlockedQuaiPerShare,
      waitDays: maturityDays,
      deltaBps: 0,
    },
    qiConvert: {
      wholeQit,
      qitTruncationLossBps,
      cubicSlipBps,
      quaiPerShare: netQiConvertedQuaiPerShare,
      waitDays: qiTotalWaitDays,
      deltaBps: qiVsQuaiBps,
    },
    lmtLock3Instant: {
      mintBonusBps: bonusBps,
      deskDiscountBps,
      breakEvenDiscountBps: beDiscountBps,
      batchBaseQuai,
      lifecycleGasQuai: tranche.lifecycleGasQuai,
      quaiPerShare: lmtNetQuaiPerShare,
      waitDays: 0, // instant liquidity upon tranche fill on UnlockDesk
      deltaBps: tranche.netGainVsUnlockedBps,
      gasEfficient: tranche.gasEfficient,
      warning: tranche.warning,
    },
  };
}
