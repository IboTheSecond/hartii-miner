// Quai coinbase ledger advisor & UnlockDesk on-chain burn-guard.
// Aligned with go-quai core/state_processor.go & params/protocol_params.go (audited 2026-12-15..18).
import { checkQuaiAddress } from '../address.mjs';
import { keccak256 } from '../lib/keccak.mjs';
import { LOCKUP_BLOCKS } from './rewards.mjs';
import { BPS, WEI, lockBonusBps, lockedFaceWei, discountPriceWei, breakEvenDiscountBps } from '../pool/lmt.mjs';

export const LIVE_UNLOCK_DESK_ADDRESS = '0x0073d63dF79E11AF570C08E83ac7F59d995582bF';
// Deprecated v1 UnlockDesk (kept only to warn operators who still point a node at it).
export const LEGACY_UNLOCK_DESK_ADDRESS = '0x0059B80b1c593Df5D51131e05c695908b30f0660';
// Pinned Cyprus-1 UnlockDesk v2 runtime bytecode keccak256 hash (13,051 bytes deployed at LIVE_UNLOCK_DESK_ADDRESS, block 11,671,310).
export const KNOWN_UNLOCK_DESK_CODE_HASHES = Object.freeze(new Set([
  '0x67229faad011ba4ffe3830bc23bf44eb0faa3753c98b4340d52bb119e173e734',
]));
// Legacy v1 UnlockDesk runtime bytecode keccak256 hash (12,466 bytes at LEGACY_UNLOCK_DESK_ADDRESS).
export const LEGACY_UNLOCK_DESK_CODE_HASHES = Object.freeze(new Set([
  '0x20ad7c1ee6a0b57d58041fafcb3f983942dd803785afd112e6af342bb054a607',
]));

export const COINBASE_MATURITY_BLOCKS = LOCKUP_BLOCKS[0]; // 241,920 blocks (go-quai ConversionLockPeriod = 2 * BlocksPerWeek, ~17.9 days at 6.4 s)
export const CONVERSION_LOCK_BLOCKS = LOCKUP_BLOCKS[0];   // 241,920 blocks (go-quai ConversionLockPeriod)
export const MIN_CONVERSION_SLIP_BPS = 20;                // 0.20% minimum protocol conversion slip
export const MAX_CONVERSION_SLIP_BPS = 9000;              // 90% protocol cubic slip cap
export const TRANCHE_LIFECYCLE_GAS = 780_000n;            // mintFromPool + buy/fillBid + claimMatured (~780k gas total)
export const MIN_GAS_EFFICIENT_FACE_QUAI = 1000;          // minimum face QUAI on Cyprus-1 (~34k-40.5k gwei baseFee)

/**
 * Validates that a lockup contract address (such as UnlockDesk) is NEVER paired with lockByte=0 (--node.coinbase-lockup 0).
 * In go-quai, setting --node.lockup-contract-address with lockup byte 0 routes coinbase ETXs into the contract (vm.AddNewLock)
 * while earning 0% lockup bonus. UnlockDesk tranches require lockByte 1..3 (3m, 6m, 12m).
 */
export function validateLockupContractConfig({ lockupContract, lockByte = 0 } = {}) {
  if (!lockupContract) return { ok: true, status: 'none' };
  const addr = checkQuaiAddress(lockupContract);
  if (!addr.ok) {
    return {
      ok: false,
      status: 'invalid-address',
      reason: `invalid Quai contract address (${addr.reason})${addr.suggestion ? `; use ${addr.suggestion}` : ''}`,
    };
  }
  const secondByte = parseInt(addr.address.slice(4, 6), 16);
  if (secondByte > 0x7f) {
    return {
      ok: false,
      status: 'qi-ledger',
      reason: `${addr.address} is on the Qi UTXO ledger (byte[1] > 0x7f); UnlockDesk must be a Quai EVM contract`,
    };
  }
  const lb = Number(lockByte ?? 0);
  if (!(Number.isInteger(lb) && lb >= 1 && lb <= 3)) {
    return {
      ok: false,
      status: 'lock-byte-zero',
      address: addr.address,
      reason: `refusing lockByte=${lockByte ?? 0} with lockup contract ${addr.address}: go-quai --node.lockup-contract-address with --node.coinbase-lockup 0 locks coinbase ETXs inside the contract with 0% lockup bonus. Set --node.coinbase-lockup / nodeLockByte to 1..3, or remove the lockup contract`,
    };
  }
  return { ok: true, status: 'valid', address: addr.address, lockByte: lb };
}

/**
 * Verifies that an UnlockDesk address is a valid Quai EVM contract address, is not paired with lockByte=0,
 * AND has deployed runtime bytecode matching a verified UnlockDesk code hash.
 * CRITICAL SAFETY GUARD: in go-quai, pointing `--node.lockup-contract-address` at an EOA (0x code) burns locked rewards,
 * and pointing it at an unrelated contract (ERC-20, router, stub) permanently traps coinbase locks inside that contract.
 */
export async function verifyUnlockDeskCode(quai, deskAddress, { lockByte = null, allowedCodeHashes = KNOWN_UNLOCK_DESK_CODE_HASHES } = {}) {
  const addr = checkQuaiAddress(deskAddress);
  if (!addr.ok) {
    return {
      ok: false,
      status: 'invalid-address',
      reason: `invalid Quai contract address (${addr.reason})${addr.suggestion ? `; use ${addr.suggestion}` : ''}`,
      codeBytes: 0,
    };
  }
  // Qi-ledger bit check: second byte must have bit 7 == 0 (0x00..0x007f on Cyprus-1)
  const secondByte = parseInt(addr.address.slice(4, 6), 16);
  if (secondByte > 0x7f) {
    return {
      ok: false,
      status: 'qi-ledger',
      reason: `${addr.address} is on the Qi UTXO ledger (byte[1] > 0x7f); UnlockDesk must be a Quai EVM contract`,
      codeBytes: 0,
    };
  }
  if (lockByte !== null) {
    const lbCheck = validateLockupContractConfig({ lockupContract: addr.address, lockByte });
    if (!lbCheck.ok) {
      return {
        ok: false,
        status: lbCheck.status,
        address: addr.address,
        reason: lbCheck.reason,
        codeBytes: 0,
      };
    }
  }
  try {
    const code = await quai.call('quai_getCode', [addr.address, 'latest']);
    const hex = typeof code === 'string' ? code.replace(/^0x/i, '') : '';
    const codeBytes = Math.floor(hex.length / 2);
    if (codeBytes === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
      return {
        ok: false,
        status: 'empty',
        reason: `${addr.address} has NO deployed bytecode on Cyprus-1 (quai_getCode = 0x). NEVER point go-quai --node.lockup-contract-address at an empty address or coinbase rewards will burn`,
        codeBytes: 0,
      };
    }
    const codeHash = '0x' + keccak256(Buffer.from(hex, 'hex')).toString('hex');
    const normalizedAllowed = new Set([...(allowedCodeHashes || [])].map((h) => String(h).toLowerCase()));
    if (!normalizedAllowed.has(codeHash.toLowerCase())) {
      if (LEGACY_UNLOCK_DESK_CODE_HASHES.has(codeHash.toLowerCase())) {
        return {
          ok: true,
          status: 'unlockdesk-legacy',
          address: addr.address,
          codeBytes,
          codeHash,
          warning: `deprecated UnlockDesk v1 bytecode detected at ${addr.address}; upgrade --node.lockup-contract-address to v2 (${LIVE_UNLOCK_DESK_ADDRESS})`,
        };
      }
      return {
        ok: false,
        status: 'unknown-contract',
        address: addr.address,
        codeBytes,
        codeHash,
        reason: `${addr.address} has ${codeBytes} bytes of bytecode (keccak256 ${codeHash}), which does NOT match verified UnlockDesk runtime bytecode. Never point go-quai --node.lockup-contract-address at an unverified contract or coinbase locks will be trapped`,
      };
    }
    return { ok: true, status: 'unlockdesk', address: addr.address, codeBytes, codeHash };
  } catch (e) {
    return { ok: false, status: 'rpc-error', reason: `could not verify bytecode via quai_getCode: ${e.message}`, codeBytes: 0 };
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
