// Bitcoin-family primitives shared by the pool, Quai and Hathor code. Node built-ins only.
import { createHash, scryptSync } from 'node:crypto';

export const sha256 = (b) => createHash('sha256').update(b).digest();
export const sha256d = (b) => sha256(sha256(b));
/** Reversed copy of a Buffer or hex string (returns a Buffer). */
export const rev = (b) => Buffer.from(typeof b === 'string' ? Buffer.from(b, 'hex') : b).reverse();
/** Reverse the bytes inside every 4-byte word of a hex string (stratum prevhash convention). */
export const swapWords = (hex) => hex.match(/.{8}/g).map((w) => rev(w).toString('hex')).join('');
export const hex = (b) => Buffer.from(b).toString('hex');

export function varint(n) {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
  if (n <= 0xffffffff) { const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b; }
  const b = Buffer.alloc(9); b[0] = 0xff; b.writeBigUInt64LE(BigInt(n), 1); return b;
}

/** coinbase = coinb1 + extranonce1 + extranonce2 + coinb2 (all hex strings). */
export const buildCoinbase = (coinb1, en1, en2, coinb2) => Buffer.from(coinb1 + en1 + en2 + coinb2, 'hex');

/**
 * Merkle root (natural byte order, i.e. the bytes that go into the header) from a coinbase and a branch.
 * `branchNatural` = stratum-style branch hashes, hex in natural order (hashed as-is).
 */
export function merkleRoot(coinbase, branchNatural) {
  let h = sha256d(coinbase);
  for (const b of branchNatural) h = sha256d(Buffer.concat([h, Buffer.isBuffer(b) ? b : Buffer.from(b, 'hex')]));
  return h;
}

/** 80-byte block header. prevhashStratum = prev hash with each 4-byte word byte-swapped (mining.notify form). */
export function buildHeader({ version, prevhashStratum, merkleRoot: root, ntime, nbits, nonce }) {
  const h = Buffer.alloc(80);
  h.writeUInt32LE(version >>> 0, 0);
  Buffer.from(swapWords(prevhashStratum), 'hex').copy(h, 4);
  Buffer.from(root).copy(h, 36);
  h.writeUInt32LE(ntime >>> 0, 68);
  h.writeUInt32LE(nbits >>> 0, 72);
  h.writeUInt32LE(nonce >>> 0, 76);
  return h;
}

/** A sha256d digest (natural bytes) read as the 256-bit number that PoW compares against the target. */
export const hashToBig = (digest) => BigInt('0x' + rev(digest).toString('hex'));

export function compactToTarget(nbits) {
  const exp = nbits >>> 24, mant = BigInt(nbits & 0x007fffff);
  return exp <= 3 ? mant >> BigInt(8 * (3 - exp)) : mant << BigInt(8 * (exp - 3));
}

const SCALE = 1 << 20;
/** Stratum difficulty -> share target, go-quai convention: SHA diff 1 = 2^32 hashes (target 2^224/d); Scrypt diff 1 = 2^16 hashes (pass 240). */
export function diffToTarget(d, diff1Bits = 224) {
  const scaled = BigInt(Math.max(1, Math.round(d * SCALE)));
  const t = (1n << (BigInt(diff1Bits) + 20n)) / scaled;
  const max = (1n << 256n) - 1n;
  return t > max ? max : t;
}
/** Inverse (approximate): the stratum difficulty a hash achieved. */
export const hashToDiff = (h) => (h === 0n ? Infinity : Number((1n << 256n) * 1_000_000n / h) / 1e6 / 2 ** 32);

/** Litecoin-style scrypt PoW hash of an 80-byte header (N=1024, r=1, p=1, header as password and salt). */
export const scryptHash = (header) => scryptSync(header, header, 32, { N: 1024, r: 1, p: 1 });
