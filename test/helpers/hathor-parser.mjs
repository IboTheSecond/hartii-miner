// Test-side re-implementation of hathor-core's merged-mining checks, written from the Python source:
//   hathor/transaction/aux_pow.py          (BitcoinAuxPow.from_bytes / verify_magic_number / verify_merkle_path / calculate_hash)
//   hathor/transaction/merge_mined_block.py (block = funds + graph + aux_pow, no headers)
//   hathor/transaction/vertex_parser/_block.py + _common.py (funds and graph layouts)
//   hathor/verification/vertex_verifier.py  (verify_pow: hash < 2**(256-weight))
//   hathor/merged_mining/bitcoin.py        (sha256d_hash returns REVERSED digest; merkle concat reverses both sides)
import { createHash } from 'node:crypto';
const sha256 = (b) => createHash('sha256').update(b).digest();
const sha256dRev = (b) => Buffer.from(sha256(sha256(b))).reverse(); // hathor's sha256d_hash
export const MAGIC = Buffer.from('Hath');

function readVarint(c) { // bitcoin varint as read_varint in hathor.merged_mining.bitcoin
  const f = c.buf[c.pos++];
  if (f < 0xfd) return f;
  if (f === 0xfd) { const v = c.buf.readUInt16LE(c.pos); c.pos += 2; return v; }
  if (f === 0xfe) { const v = c.buf.readUInt32LE(c.pos); c.pos += 4; return v; }
  const v = Number(c.buf.readBigUInt64LE(c.pos)); c.pos += 8; return v;
}
const readN = (c, n) => { const v = c.buf.subarray(c.pos, c.pos + n); if (v.length !== n) throw new Error('short read'); c.pos += n; return Buffer.from(v); };
const readBytes = (c) => readN(c, readVarint(c));

export function parseAuxPow(buf) {
  const c = { buf, pos: 0 };
  const header_head = readN(c, 36);
  const coinbase_head = readBytes(c);
  const coinbase_tail = readBytes(c);
  const n = readVarint(c);
  if (n > 100) throw new Error('invalid merkle path count');
  const merkle_path = []; for (let i = 0; i < n; i++) merkle_path.push(readN(c, 32));
  const header_tail = readN(c, 12);
  if (c.pos !== buf.length) throw new Error('trailing bytes in aux_pow');
  return { header_head, coinbase_head, coinbase_tail, merkle_path, header_tail };
}

export function verifyMagic(ap) {
  const i = ap.coinbase_head.indexOf(MAGIC);
  if (i === -1) throw new Error('AuxPowNoMagicError');
  if (i < ap.coinbase_head.length - MAGIC.length) throw new Error('AuxPowUnexpectedMagicError');
}
export function verifyMerklePath(ap, max = 12) {
  if (ap.merkle_path.length > max) throw new Error('AuxPowLongMerklePathError');
}
/** Parent block hash (display order Buffer), exactly BitcoinAuxPow.calculate_hash. */
export function calculateHash(ap, baseBlockHash) {
  let cur = sha256dRev(Buffer.concat([ap.coinbase_head, baseBlockHash, ap.coinbase_tail]));
  for (const p of ap.merkle_path) cur = sha256dRev(Buffer.concat([Buffer.from(cur).reverse(), Buffer.from(p).reverse()]));
  const merkleRoot = Buffer.from(cur).reverse();
  return sha256dRev(Buffer.concat([ap.header_head, merkleRoot, ap.header_tail]));
}

/** Parse a serialized MergeMinedBlock (funds + graph + aux_pow). */
export function parseBlock(buf) {
  const c = { buf, pos: 0 };
  const signal_bits = c.buf[c.pos++], version = c.buf[c.pos++], nOut = c.buf[c.pos++];
  const outputs = [];
  for (let i = 0; i < nOut; i++) {
    let value; const first = c.buf[c.pos];
    if (first & 0x80) { value = -c.buf.readBigInt64BE(c.pos); c.pos += 8; value = BigInt(value); if (value <= 0x7fffffffn) throw new Error('non-canonical 8 byte value'); } else { value = BigInt(c.buf.readInt32BE(c.pos)); c.pos += 4; if (value <= 0n) throw new Error('value must be positive'); }
    const token_data = c.buf[c.pos++]; const sl = c.buf.readUInt16BE(c.pos); c.pos += 2; const script = readN(c, sl);
    outputs.push({ value, token_data, script });
  }
  const fundsLen = c.pos;
  const weight = c.buf.readDoubleBE(c.pos); c.pos += 8; const timestamp = c.buf.readUInt32BE(c.pos); c.pos += 4;
  const np = c.buf[c.pos++]; const parents = []; for (let i = 0; i < np; i++) parents.push(readN(c, 32));
  const dl = c.buf[c.pos++]; const data = readN(c, dl);
  const graphEnd = c.pos;
  const aux_pow = parseAuxPow(buf.subarray(c.pos));
  return { signal_bits, version, outputs, weight, timestamp, parents, data, aux_pow, funds: buf.subarray(0, fundsLen), graph: buf.subarray(fundsLen, graphEnd) };
}
/** Block hash and base hash, per Block.get_mining_base_hash / calculate_hash. */
export function baseBlockHash(b) { return sha256dRev(Buffer.concat([sha256(b.funds), sha256(b.graph)])); }
export function verifyBlock(buf) {
  const b = parseBlock(buf);
  if (b.version !== 3) throw new Error('not a MERGE_MINED_BLOCK');
  verifyMagic(b.aux_pow); verifyMerklePath(b.aux_pow);
  const base = baseBlockHash(b);
  const hash = calculateHash(b.aux_pow, base);
  const target = BigInt(Math.pow(2, 256 - b.weight)); // int(2**(256-weight) - 1) in float math
  const numeric = BigInt('0x' + hash.toString('hex'));
  return { block: b, base, hash, target, powOk: numeric < target };
}
