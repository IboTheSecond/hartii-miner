// Turns a Quai SOAP SHA template (+ optionally a Hathor merged-mining template) into one stratum job.
//
// Coinbase layout (go-quai doc/soap.md + core/types/auxpow_coinbase_utils.go, code-read):
//   coinbase = coinb1 + [free 42-byte push: en1(4) en2(8) extradata(30)] + rest-of-coinb2
// Everything outside that free push is signed donor data and stays byte-identical. We re-cut the 42 bytes:
//   Hathor layout (a Hathor payout address is configured):
//     coinb1' = coinb1 + 36 bytes ('Hath' + Hathor base hash, or a pool tag when Hathor is not available)
//     extranonce1 = 2 bytes (ours), extranonce2 = 4 bytes (the miner's)    -> 36 + 2 + 4 = 42
//     coinb2' = coinb2 minus its first 30 bytes
//   Quai-only layout (no Hathor address): extranonce1 = 4, extranonce2 = 4,
//     coinb2' = 4 zero bytes (pad) + pool tag (30 bytes) + coinb2 minus its first 30 bytes   (same trick as go-quai stratum)
import { rev, swapWords } from '../lib/btc.mjs';
import { compareCoinbases, parseCoinbase } from '../quai/coinbase-check.mjs';
import { MAGIC, MAX_MERKLE_PATH, baseHash, targetForWeight } from '../hathor/block.mjs';

export const POOL_TAG = '/hartii-miner/';
const AUX_BYTES = 30; // coinbaseAuxExtraBytesLength

const padHex = (ascii, bytes) => Buffer.concat([Buffer.from(ascii), Buffer.alloc(bytes)]).subarray(0, bytes).toString('hex');

/**
 * @param {object} p
 * @param {string} p.id          job id
 * @param {object} p.quai        result of quai_getBlockTemplate (sha rules)
 * @param {object|null} p.hathor parsed Hathor template (src/hathor/block.mjs parseTemplate) or null
 * @param {boolean} p.hathorEnabled a Hathor payout address is configured (selects the coinbase layout)
 */
export function buildJob({ id, quai, hathor, hathorEnabled, commit = true, tag = POOL_TAG }) {
  const cb1 = Buffer.from(quai.coinb1, 'hex');
  const branchDisplay = quai.merklebranch;
  const branchNatural = branchDisplay.map((h) => rev(h).toString('hex'));
  const coinb2Rest = quai.coinb2.slice(AUX_BYTES * 2);

  let hathorActive = false, hathorSkipReason = null;
  if (hathorEnabled) {
    if (!commit) hathorSkipReason = 'guard';
    else if (!hathor) hathorSkipReason = 'no-template';
    else if (branchDisplay.length > MAX_MERKLE_PATH) hathorSkipReason = 'merkle-path-too-long';
    else if (cb1.indexOf(MAGIC) !== -1) hathorSkipReason = 'magic-in-coinbase-head';
    else hathorActive = true;
    if (hathorActive) { // static structure gate: same parse as go-quai, same bytes outside the free push
      const orig = Buffer.from(quai.coinb1 + '00'.repeat(12) + quai.coinb2, 'hex');
      const cand = Buffer.from(quai.coinb1 + Buffer.concat([MAGIC, baseHash(hathor)]).toString('hex') + '0000' + '00000000' + coinb2Rest, 'hex');
      const chk = compareCoinbases(orig, cand);
      if (!chk.ok) { hathorActive = false; hathorSkipReason = `structure-check: ${chk.problems[0]}`; }
    }
  }

  // Signature time of the template (coinbase scriptSig, go-quai ExtractSignatureTimeFromCoinbase): the node discounts a share by its age against it.
  let signatureTime = null;
  try { signatureTime = parseCoinbase(Buffer.from(quai.coinb1 + '00'.repeat(12) + quai.coinb2, 'hex')).signatureTime; } catch { /* odd template: no discount info */ }
  const prevNatural = rev(quai.previousblockhash).toString('hex');
  const job = {
    id,
    createdAt: Date.now(),
    quai,
    height: quai.height,
    quaiHeight: quai.quaiheight,
    quairoot: quai.quairoot,
    version: quai.version >>> 0,
    nbits: parseInt(quai.bits, 16) >>> 0,
    ntime: quai.curtime >>> 0,
    mintime: (quai.mintime ?? quai.curtime) >>> 0,
    signatureTime,
    prevhashStratum: swapWords(prevNatural),
    branchDisplay,
    branchNatural,
    quaiTarget: BigInt('0x' + quai.target),
    hathorActive,
    hathorSkipReason,
    hathor: null,
    seen: new Set(),
  };
  if (hathorEnabled) {
    job.en1Size = 2; job.en2Size = 4;
    const region = hathorActive ? Buffer.concat([MAGIC, baseHash(hathor)]).toString('hex') : padHex(tag, 36);
    job.coinb1 = quai.coinb1 + region;
    job.coinb2 = coinb2Rest;
    if (hathorActive) job.hathor = { tpl: hathor, baseHash: baseHash(hathor), target: targetForWeight(hathor.weight), weight: hathor.weight };
  } else {
    job.en1Size = 4; job.en2Size = 4;
    job.coinb1 = quai.coinb1;
    job.coinb2 = '00000000' + padHex(tag, AUX_BYTES) + coinb2Rest;
  }
  return job;
}

/** mining.notify params for a job. */
export const notifyParams = (job, clean) => [
  job.id, job.prevhashStratum, job.coinb1, job.coinb2, job.branchNatural,
  job.version.toString(16).padStart(8, '0'), job.nbits.toString(16).padStart(8, '0'), job.ntime.toString(16).padStart(8, '0'), clean,
];
