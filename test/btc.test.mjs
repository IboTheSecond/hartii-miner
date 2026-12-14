// Real-block vector: Bitcoin mainnet block 119995 (see fixtures/btc-block-119995.json for the source and how the
// merkle branch was derived). Proves our coinbase, merkle, header and hash code against consensus data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sha256d, rev, swapWords, merkleRoot, buildCoinbase, buildHeader, hashToBig, diffToTarget, compactToTarget, varint } from '../src/lib/btc.mjs';

const V = JSON.parse(readFileSync(new URL('./fixtures/btc-block-119995.json', import.meta.url), 'utf8'));
const hdr = Buffer.from(V.header, 'hex');

// split the real coinbase: coinb1 | en1 (2 bytes) | en2 (1 byte) | coinb2
const cbHex = V.coinbase;
const OFF = 41 * 2 + 5 * 2; // inside the scriptSig, after the 4-byte height push and size byte
const coinb1 = cbHex.slice(0, OFF), en1 = cbHex.slice(OFF, OFF + 4), en2 = cbHex.slice(OFF + 4, OFF + 6), coinb2 = cbHex.slice(OFF + 6);

test('coinbase = coinb1 + en1 + en2 + coinb2 reproduces the real coinbase and txid', () => {
  const cb = buildCoinbase(coinb1, en1, en2, coinb2);
  assert.equal(cb.toString('hex'), cbHex);
  assert.equal(rev(sha256d(cb)).toString('hex'), V.txids[0]);
});

test('merkle root from coinbase + branch matches the real header (6 tx, odd levels)', () => {
  const cb = buildCoinbase(coinb1, en1, en2, coinb2);
  const root = merkleRoot(cb, V.merklebranchDisplay.map((h) => rev(Buffer.from(h, 'hex')).toString('hex'))); // stratum branch = natural order
  assert.equal(root.toString('hex'), hdr.subarray(36, 68).toString('hex'));
  assert.equal(rev(root).toString('hex'), V.merkleRoot);
});

test('header build from stratum-style fields hashes to the real block hash', () => {
  const version = hdr.readUInt32LE(0).toString(16).padStart(8, '0');
  const prevNatural = hdr.subarray(4, 36);
  const stratumPrev = swapWords(prevNatural.toString('hex')); // what mining.notify carries
  const ntime = hdr.readUInt32LE(68), nbits = hdr.readUInt32LE(72), nonce = hdr.readUInt32LE(76);
  const root = hdr.subarray(36, 68);
  const built = buildHeader({ version: parseInt(version, 16), prevhashStratum: stratumPrev, merkleRoot: root, ntime, nbits, nonce });
  assert.equal(built.toString('hex'), V.header);
  assert.equal(rev(sha256d(built)).toString('hex'), V.blockHash);
  // the real block's hash must meet its own compact target
  assert.ok(hashToBig(sha256d(built)) <= compactToTarget(nbits));
});

test('swapWords is its own inverse and swaps inside each 4-byte word', () => {
  assert.equal(swapWords('00010203' + '04050607'), '03020100' + '07060504');
  const h = 'aabbccdd'.repeat(8);
  assert.equal(swapWords(swapWords(h)), h);
});

test('diffToTarget follows go-quai stratum: diff1 = 2^32 hashes (target = 2^224 / d)', () => {
  assert.equal(diffToTarget(1), 1n << 224n);
  assert.equal(diffToTarget(2), 1n << 223n);
  assert.equal(diffToTarget(0.5), 1n << 225n);
  assert.ok(diffToTarget(1e-9) <= (1n << 256n) - 1n); // never exceeds 256 bits
});

test('varint encodes Bitcoin compact sizes', () => {
  assert.equal(varint(1).toString('hex'), '01');
  assert.equal(varint(0xfc).toString('hex'), 'fc');
  assert.equal(varint(0xfd).toString('hex'), 'fdfd00');
  assert.equal(varint(0x10000).toString('hex'), 'fe00000100');
});
