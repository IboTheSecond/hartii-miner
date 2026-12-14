// Double SHA-256 of an 80-byte block header with the nonce (bytes 76..79, little endian) as the only thing that changes.
// The first 64 bytes never change, so their compression is done once (the midstate). Measured on this machine against
// node:crypto createHash twice per hash: about 4-5x faster, because crypto's per-call overhead dominates for tiny inputs.
// (WebAssembly was not built: no toolchain is allowed in this repo, and this already beats node:crypto; see README, CPU lane.)
const K = new Int32Array([0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
const IV = new Int32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);

function compress(W, st, out) {
  let a = st[0], b = st[1], c = st[2], d = st[3], e = st[4], f = st[5], g = st[6], h = st[7];
  for (let i = 0; i < 64; i++) {
    if (i >= 16) {
      const x = W[i - 15], y = W[i - 2];
      W[i] = (W[i - 16] + (((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)) + W[i - 7] + (((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10))) | 0;
    }
    const t1 = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
    const t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  out[0] = (st[0] + a) | 0; out[1] = (st[1] + b) | 0; out[2] = (st[2] + c) | 0; out[3] = (st[3] + d) | 0;
  out[4] = (st[4] + e) | 0; out[5] = (st[5] + f) | 0; out[6] = (st[6] + g) | 0; out[7] = (st[7] + h) | 0;
}

const bswap = (x) => (((x & 0xff) << 24) | ((x & 0xff00) << 8) | ((x >>> 8) & 0xff00) | (x >>> 24)) >>> 0;

export class HeaderScanner {
  /** @param {Buffer} header80 the header; the nonce bytes are ignored */
  constructor(header80) {
    this.W = new Int32Array(64); this.mid = new Int32Array(8); this.s2 = new Int32Array(8); this.s3 = new Int32Array(8);
    this.w0 = header80.readInt32BE(64); this.w1 = header80.readInt32BE(68); this.w2 = header80.readInt32BE(72);
    const W = this.W; for (let i = 0; i < 16; i++) W[i] = header80.readInt32BE(i * 4);
    compress(W, IV, this.mid);
  }
  /** Runs both compressions for one nonce; leaves the digest words in this.s3. */
  #run(nonce) {
    const W = this.W;
    W[0] = this.w0; W[1] = this.w1; W[2] = this.w2;
    W[3] = bswap(nonce >>> 0) | 0; // the header holds the nonce little endian, SHA-256 reads big endian words
    W[4] = 0x80000000 | 0; for (let k = 5; k < 15; k++) W[k] = 0; W[15] = 640;
    compress(W, this.mid, this.s2);
    for (let k = 0; k < 8; k++) W[k] = this.s2[k];
    W[8] = 0x80000000 | 0; for (let k = 9; k < 15; k++) W[k] = 0; W[15] = 256;
    compress(W, IV, this.s3);
  }
  /** Top 32 bits of the hash read as a little-endian 256-bit number (what the target compare looks at first). */
  top(nonce) { this.#run(nonce); return bswap(this.s3[7]); }
  /** Full 32-byte digest in the order SHA-256 outputs it (same as crypto). Call after top() for the same nonce, or alone. */
  digest(nonce) { this.#run(nonce); const b = Buffer.allocUnsafe(32); for (let k = 0; k < 8; k++) b.writeInt32BE(this.s3[k], k * 4); return b; }
  /** Digest of the last run (no recompute). */
  last() { const b = Buffer.allocUnsafe(32); for (let k = 0; k < 8; k++) b.writeInt32BE(this.s3[k], k * 4); return b; }
}
