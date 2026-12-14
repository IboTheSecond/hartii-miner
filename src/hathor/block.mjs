// Hathor merge-mined block: template parsing, base hash, aux_pow and block serialization.
// Written from hathor-core (HathorNetwork/hathor-core, read in place):
//   hathor/transaction/aux_pow.py, merge_mined_block.py, vertex_parser/_block.py + _common.py,
//   hathorlib/serialization/encoding/output_value.py, hathor/merged_mining/bitcoin.py.
import { sha256, sha256d, varint } from '../lib/btc.mjs';

export const MAGIC = Buffer.from('Hath'); // hathor.merged_mining.coordinator.MAGIC_NUMBER
export const MAX_MERKLE_PATH = 12;         // limit checked by Hathor's verifier for the parent merkle path

/** hathorlib output-value encoding, V1: 4-byte positive int up to 2^31-1, else 8-byte negative int. */
export function encodeOutputValue(v) {
  if (v <= 0n) throw new Error('output value must be strictly positive');
  if (v <= 0x7fffffffn) { const b = Buffer.alloc(4); b.writeInt32BE(Number(v)); return b; }
  if (v > 2n ** 63n) throw new Error('output value too big');
  const b = Buffer.alloc(8); b.writeBigInt64BE(-v); return b;
}

/** Parse the JSON from GET /v1a/get_block_template?capabilities=mergedmining[&address=...]. */
export function parseTemplate(json) {
  if (json.version !== 3) throw new Error(`unexpected Hathor block version ${json.version} (merge-mined blocks are 3)`);
  return {
    version: json.version,
    signalBits: json.signal_bits ?? 0,
    weight: json.weight,
    timestamp: json.timestamp,
    parents: json.parents.map((p) => Buffer.from(p, 'hex')),
    outputs: json.outputs.map((o) => ({ value: BigInt(o.value), tokenData: o.token_data, script: Buffer.from(o.script || '', 'base64') })),
    data: Buffer.from(json.data || '', 'base64'),
    height: json.metadata?.height ?? null,
  };
}

export function fundsStruct(t) {
  const parts = [Buffer.from([t.signalBits, t.version, t.outputs.length])];
  for (const o of t.outputs) {
    const sl = Buffer.alloc(2); sl.writeUInt16BE(o.script.length);
    parts.push(encodeOutputValue(o.value), Buffer.from([o.tokenData]), sl, o.script);
  }
  return Buffer.concat(parts);
}

export function graphStruct(t) {
  const head = Buffer.alloc(13);
  head.writeDoubleBE(t.weight, 0); head.writeUInt32BE(t.timestamp, 8); head[12] = t.parents.length;
  return Buffer.concat([head, ...t.parents, Buffer.from([t.data.length]), t.data]);
}

/** Block.get_mining_base_hash(): sha256d_hash(sha256(funds) + sha256(graph + headers)), which hathor returns REVERSED. */
export function baseHash(t) {
  return Buffer.from(sha256d(Buffer.concat([sha256(fundsStruct(t)), sha256(graphStruct(t))]))).reverse();
}

/** BaseTransaction.get_target(): int(2**(256 - weight) - 1) in float math; a hash must be strictly below it. */
export const targetForWeight = (w) => BigInt(Math.pow(2, 256 - w));

/** BitcoinAuxPow serialization. merklePathDisplay = hex strings in display (big-endian) order, as hathor stores them. */
export function buildAuxPow({ header, coinbase, baseHash: bh, merklePathDisplay }) {
  const first = coinbase.indexOf(bh);
  if (first === -1 || coinbase.indexOf(bh, first + 1) !== -1) throw new Error('coinbase must hold the Hathor commitment exactly once');
  const head = coinbase.subarray(0, first), tail = coinbase.subarray(first + 32);
  if (head.indexOf(MAGIC) !== head.length - MAGIC.length) throw new Error('commitment: the first "Hath" must sit at the end of coinbase_head');
  if (merklePathDisplay.length > MAX_MERKLE_PATH) throw new Error('commitment: merkle path too long for Hathor');
  return Buffer.concat([
    header.subarray(0, 36),
    varint(head.length), head,
    varint(tail.length), tail,
    varint(merklePathDisplay.length), ...merklePathDisplay.map((h) => Buffer.from(h, 'hex')),
    header.subarray(68, 80),
  ]);
}

/** Full MergeMinedBlock bytes (hex): funds + graph + aux_pow (no headers), the body of POST /v1a/submit_block. */
export const serializeBlock = (t, auxPow) => Buffer.concat([fundsStruct(t), graphStruct(t), auxPow]).toString('hex');
