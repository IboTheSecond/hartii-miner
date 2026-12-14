// KawPoW pieces that do NOT need the DAG: seed hash, the final hash computed from a claimed mix hash, header serialization.
// The expensive part (the mix, 64 DAG loops) is done by the GPU; the node verifies it fully on submit (quai_submitKawpowBlock).
// We therefore can tell whether a claimed (nonce, mix) meets the chain target, but cannot tell whether the mix itself is honest.
// Source: go-quai consensus/kawpow/algorithm_kawpow.go + core/types/ravencoin.go (read in place with gh api).
import { sha256d, rev } from '../lib/btc.mjs';
import { keccak256, keccakF800 } from '../lib/keccak.mjs';

export const EPOCH_LENGTH = 7500; // go-quai kawpow.C_epochLength
const RAVENCOIN = Uint32Array.from('RAVENCOINKAWPOW', (c) => c.charCodeAt(0)); // 15 words: 0x52 0x41 0x56 ...
// go-quai spells the first constant 0x72 ('r'), the rest upper case; keep it byte-exact:
RAVENCOIN[0] = 0x72;

/** KawpowDiff1 from go-quai stratum/kawpow.go: stratum difficulty 1 = target 0x00000000ff000000...00 (about 2^32 hashes). */
export const KAWPOW_DIFF1 = 0xffn << 216n;

const seeds = [Buffer.alloc(32)];
export function seedHash(epoch) {
  while (seeds.length <= epoch) seeds.push(keccak256(seeds[seeds.length - 1]));
  return seeds[epoch];
}
export const epochOf = (height) => Math.floor(height / EPOCH_LENGTH);

const words = (b) => { const w = new Uint32Array(8); for (let i = 0; i < 8; i++) w[i] = b.readUInt32LE(i * 4); return w; };

/**
 * Final KawPoW digest for a header hash, 64-bit nonce and mix hash.
 * @param {Buffer} headerHash 32 bytes exactly as the stratum notify carries them (display order = reversed sha256d)
 * @param {bigint} nonce 64-bit nonce
 * @param {Buffer} mix 32 bytes exactly as the miner submits them
 * @returns {Buffer} 32-byte digest; the PoW value is this read as a big-endian number (go-quai: SetBytes(powHash))
 */
export function finalDigest(headerHash, nonce, mix) {
  const st = new Uint32Array(25);
  st.set(words(headerHash), 0);
  st[8] = Number(nonce & 0xffffffffn); st[9] = Number((nonce >> 32n) & 0xffffffffn);
  for (let i = 10; i < 25; i++) st[i] = RAVENCOIN[i - 10];
  keccakF800(st);
  const fin = new Uint32Array(25);
  fin.set(st.subarray(0, 8), 0); fin.set(words(mix), 8);
  for (let i = 16; i < 25; i++) fin[i] = RAVENCOIN[i - 16];
  keccakF800(fin);
  const out = Buffer.alloc(32); for (let i = 0; i < 8; i++) out.writeUInt32LE(fin[i], i * 4);
  return out;
}
export const digestToBig = (d) => BigInt('0x' + d.toString('hex'));

/** The 80 bytes that are hashed to make the KawPoW header hash (nonce and mix excluded). Inputs in natural (internal) byte order. */
export function kawInput({ version, prevNatural, merkleNatural, time, bits, height }) {
  const b = Buffer.alloc(80);
  b.writeInt32LE(version | 0, 0); Buffer.from(prevNatural).copy(b, 4); Buffer.from(merkleNatural).copy(b, 36);
  b.writeUInt32LE(time >>> 0, 68); b.writeUInt32LE(bits >>> 0, 72); b.writeUInt32LE(height >>> 0, 76);
  return b;
}
/** Display-order header hash (what goes into mining.notify). */
export const kawHeaderHashDisplay = (input80) => rev(sha256d(input80));

/** 120-byte header for quai_submitKawpowBlock: input80 + nonce64 LE + mix (reversed, as go-quai stores the miner's big-endian hex). */
export function kawHeader(input80, nonce, mixSubmitted) {
  const b = Buffer.alloc(120); input80.copy(b, 0); b.writeBigUInt64LE(BigInt(nonce), 80); rev(mixSubmitted).copy(b, 88); return b;
}

/** Stratum difficulty -> 32-byte target hex (KawpowDiff1 / d), as go-quai sendKawpowJob does. */
export function diffToTargetHex(d) {
  const scaled = BigInt(Math.max(1, Math.round(d * 2 ** 20)));
  let t = (KAWPOW_DIFF1 << 20n) / scaled; const max = (1n << 256n) - 1n; if (t > max) t = max;
  return t.toString(16).padStart(64, '0');
}
export const targetToDiff = (t) => (t <= 0n ? Infinity : Number((KAWPOW_DIFF1 << 20n) / t) / 2 ** 20);
