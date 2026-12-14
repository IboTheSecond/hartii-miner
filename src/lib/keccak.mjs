// Legacy Keccak-256 (Ethereum/Quai flavour, 0x01 padding; node:crypto only has SHA-3's 0x06 padding) and the
// Keccak-f[800] permutation KawPoW uses. Pure JS, no dependencies. Used for the Quai address checksum and the
// KawPoW seed hash / final hash.
const M64 = (1n << 64n) - 1n;
const RC = [0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n];
const ROTC = [1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44];
const PILN = [10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1];
const rotl64 = (x, n) => ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64;

function f1600(st) {
  const bc = new Array(5);
  for (let r = 0; r < 24; r++) {
    for (let i = 0; i < 5; i++) bc[i] = st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20];
    for (let i = 0; i < 5; i++) { const t = bc[(i + 4) % 5] ^ rotl64(bc[(i + 1) % 5], 1); for (let j = 0; j < 25; j += 5) st[j + i] ^= t; }
    let t = st[1];
    for (let i = 0; i < 24; i++) { const j = PILN[i]; const b0 = st[j]; st[j] = rotl64(t, ROTC[i]); t = b0; }
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i++) bc[i] = st[j + i];
      for (let i = 0; i < 5; i++) st[j + i] ^= (~bc[(i + 1) % 5] & M64) & bc[(i + 2) % 5];
    }
    st[0] ^= RC[r];
  }
}

export function keccak256(input) {
  const data = Buffer.from(input), rate = 136, st = new Array(25).fill(0n);
  const padded = Buffer.alloc(Math.ceil((data.length + 1) / rate) * rate); data.copy(padded);
  padded[data.length] ^= 0x01; padded[padded.length - 1] ^= 0x80;
  for (let o = 0; o < padded.length; o += rate) {
    for (let i = 0; i < rate / 8; i++) st[i] ^= padded.readBigUInt64LE(o + i * 8);
    f1600(st);
  }
  const out = Buffer.alloc(32); for (let i = 0; i < 4; i++) out.writeBigUInt64LE(st[i], i * 8);
  return out;
}

// ---- Keccak-f[800] (32-bit lanes, 22 rounds), as in go-quai consensus/kawpow/algorithm_kawpow.go ----
const RNDC32 = new Uint32Array([0x00000001, 0x00008082, 0x0000808a, 0x80008000, 0x0000808b, 0x80000001, 0x80008081, 0x00008009, 0x0000008a, 0x00000088,
  0x80008009, 0x8000000a, 0x8000808b, 0x0000008b, 0x00008089, 0x00008003, 0x00008002, 0x00000080, 0x0000800a, 0x8000000a, 0x80008081, 0x00008080,
  0x80000001, 0x80008008]);
const rotl32 = (x, n) => { n %= 32; return n === 0 ? x >>> 0 : ((x << n) | (x >>> (32 - n))) >>> 0; };
export function keccakF800(st /* Uint32Array(25), modified in place */) {
  const bc = new Uint32Array(5);
  for (let r = 0; r < 22; r++) {
    for (let i = 0; i < 5; i++) bc[i] = st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20];
    for (let i = 0; i < 5; i++) { const t = bc[(i + 4) % 5] ^ rotl32(bc[(i + 1) % 5], 1); for (let j = 0; j < 25; j += 5) st[j + i] ^= t; }
    let t = st[1];
    for (let i = 0; i < 24; i++) { const j = PILN[i]; const b0 = st[j]; st[j] = rotl32(t, ROTC[i]); t = b0; }
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i++) bc[i] = st[j + i];
      for (let i = 0; i < 5; i++) st[j + i] ^= ~bc[(i + 1) % 5] & bc[(i + 2) % 5];
    }
    st[0] ^= RNDC32[r];
  }
}
