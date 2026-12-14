// Turns a quai_getBlockTemplate(rules:["kawpow"]) answer into a KawPoW stratum job.
// The node builds the coinbase (Quai seal hash, height, signature time are inside it); a GPU miner changes only the 64-bit nonce
// and the mix hash, so the coinbase and merkle root are fixed per template: coinbase = coinb1 + extranonce1(4) + extranonce2(8) + coinb2, all zero.
import { sha256d, rev, merkleRoot, varint } from '../lib/btc.mjs';
import { kawInput, kawHeaderHashDisplay, kawHeader, seedHash, epochOf } from './kawpow.mjs';

export function buildKawJob({ id, quai }) {
  const coinbase = Buffer.from(quai.coinb1 + '00'.repeat(12) + quai.coinb2, 'hex');
  const branchNatural = quai.merklebranch.map((h) => rev(h).toString('hex'));
  const root = merkleRoot(coinbase, branchNatural);
  if (quai.merkleroot && rev(root).toString('hex') !== quai.merkleroot.toLowerCase()) throw new Error('KawPoW template merkle root does not match the coinbase we rebuilt: refusing the job');
  const bits = parseInt(quai.bits, 16) >>> 0, height = Number(quai.height);
  const input = kawInput({ version: quai.version | 0, prevNatural: rev(quai.previousblockhash), merkleNatural: root, time: quai.curtime, bits, height });
  return {
    id, createdAt: Date.now(), quai, coinbase, input, height, bits, quaiHeight: quai.quaiheight, quairoot: quai.quairoot,
    headerHash: kawHeaderHashDisplay(input),          // Buffer, display order (what notify carries)
    seedHash: seedHash(epochOf(height)),
    quaiTarget: BigInt('0x' + quai.target),
    seen: new Set(),
  };
}

/** mining.notify params, go-quai stratum/server.go sendKawpowJob: [job_id, header_hash, seed_hash, target, clean, height, bits]. height is an integer, bits is %08x. */
export const kawNotifyParams = (job, targetHex, clean) => [job.id, job.headerHash.toString('hex'), job.seedHash.toString('hex'), targetHex, clean, job.height, job.bits.toString(16).padStart(8, '0')];

/** Block bytes for quai_submitKawpowBlock: 120-byte header, tx count 1, coinbase (core.go SubmitBlock, Kawpow branch). */
export const kawBlockHex = (job, nonce, mixSubmitted) => '0x' + Buffer.concat([kawHeader(job.input, nonce, mixSubmitted), varint(1), job.coinbase]).toString('hex');
