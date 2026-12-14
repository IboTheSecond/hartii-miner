import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTemplate, fundsStruct, graphStruct, baseHash, targetForWeight, buildAuxPow, serializeBlock, encodeOutputValue } from '../src/hathor/block.mjs';
import { buildCoinbase, buildHeader, merkleRoot, sha256d, rev, hashToBig } from '../src/lib/btc.mjs';
import { buildJob } from '../src/pool/jobs.mjs';
import { verifyBlock, parseBlock, MAGIC } from './helpers/hathor-parser.mjs';

const load = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));
const quaiTpl = load('quai-sha-template.json').result;
const hathorRaw = () => structuredClone(load('hathor-template.json'));

test('hathor output value encoding follows hathorlib (4 bytes <= 2^31-1, else 8 bytes negative)', () => {
  assert.equal(encodeOutputValue(100n).toString('hex'), '00000064');
  assert.equal(encodeOutputValue(2n ** 31n - 1n).toString('hex'), '7fffffff');
  assert.equal(encodeOutputValue(2n ** 31n).toString('hex'), 'ffffffff80000000');
  assert.equal(encodeOutputValue(2n ** 63n).toString('hex'), '8000000000000000');
  assert.throws(() => encodeOutputValue(0n));
});

test('template parse: funds and graph layout of the live Hathor merge-mined template', () => {
  const t = parseTemplate(hathorRaw());
  const funds = fundsStruct(t), graph = graphStruct(t);
  // signal_bits, version 3, one output (value 800 = 0x320), token_data 0, P2PKH script of the pinned Hartii address
  assert.equal(funds.toString('hex'), '0003' + '01' + '00000320' + '00' + '0019' + '76a914689c442437fbb5eff3267b63ee6e3501cf8b0fe988ac');
  assert.equal(graph.length, 8 + 4 + 1 + 3 * 32 + 1);
  assert.equal(graph.readDoubleBE(0), t.weight);
  assert.equal(baseHash(t).length, 32);
});

test('targetForWeight = int(2**(256-weight)) like hathor get_target', () => {
  assert.equal(targetForWeight(1), 2n ** 255n);
  assert.ok(targetForWeight(69.5) < targetForWeight(69));
});

test('buildJob embeds Hath + base hash at the end of coinbase head, 42-byte free push preserved', () => {
  const ht = parseTemplate(hathorRaw());
  const job = buildJob({ id: 'j1', quai: quaiTpl, hathor: ht, hathorEnabled: true });
  assert.equal(job.hathorActive, true);
  assert.equal(job.en1Size, 2); assert.equal(job.en2Size, 4);
  const cb = buildCoinbase(job.coinb1, '0001', '01020304', job.coinb2);
  const orig = buildCoinbase(quaiTpl.coinb1, '00000000', '0000000000000000', quaiTpl.coinb2);
  assert.equal(cb.length, orig.length, 'coinbase length unchanged');
  // everything outside the 42-byte free push is byte-identical to the Quai template (signed donor data)
  const pushStart = Buffer.from(quaiTpl.coinb1, 'hex').length;
  assert.equal(cb.subarray(0, pushStart).toString('hex'), quaiTpl.coinb1);
  assert.equal(cb.subarray(pushStart + 42).toString('hex'), quaiTpl.coinb2.slice(60));
  assert.equal(cb[pushStart - 1], 0x2a, 'free push length byte untouched');
  assert.equal(cb.subarray(pushStart, pushStart + 4).toString(), 'Hath');
  assert.equal(cb.subarray(pushStart + 4, pushStart + 36).toString('hex'), baseHash(ht).toString('hex'));
  assert.equal(cb.indexOf(MAGIC), pushStart, 'first Hath in the coinbase is ours');
});

test('a share that meets the Hathor target produces a block hathor-core would accept', () => {
  const raw = hathorRaw(); raw.weight = 1; // easy target so a CPU can hit it; structure is what we verify
  const ht = parseTemplate(raw);
  const job = buildJob({ id: 'j2', quai: quaiTpl, hathor: ht, hathorEnabled: true });
  const cb = buildCoinbase(job.coinb1, '0007', '0a0b0c0d', job.coinb2);
  const root = merkleRoot(cb, job.branchNatural);
  let nonce = 0, header;
  for (;; nonce++) { header = buildHeader({ version: job.version, prevhashStratum: job.prevhashStratum, merkleRoot: root, ntime: job.ntime, nbits: job.nbits, nonce }); if (hashToBig(sha256d(header)) < job.hathor.target) break; }
  const aux = buildAuxPow({ header, coinbase: cb, baseHash: job.hathor.baseHash, merklePathDisplay: job.branchDisplay });
  const blockHex = serializeBlock(ht, aux);
  const v = verifyBlock(Buffer.from(blockHex, 'hex'));
  assert.equal(v.powOk, true, 'PoW check from hathor verify_pow');
  assert.equal(v.base.toString('hex'), job.hathor.baseHash.toString('hex'));
  assert.equal(v.hash.toString('hex'), rev(sha256d(header)).toString('hex'), 'block hash = parent header hash');
  assert.equal(v.block.aux_pow.merkle_path.length, quaiTpl.merklebranch.length);
  assert.equal(v.block.aux_pow.coinbase_head.subarray(-4).toString(), 'Hath');
  // coinbase round trip: head + base hash + tail is the exact coinbase we hashed
  const ap = v.block.aux_pow;
  assert.equal(Buffer.concat([ap.coinbase_head, v.base, ap.coinbase_tail]).toString('hex'), cb.toString('hex'));
});

test('a hash that does not meet the weight is reported not-ok by the verifier (negative control)', () => {
  const raw = hathorRaw(); raw.weight = 200; // practically impossible
  const ht = parseTemplate(raw);
  const job = buildJob({ id: 'j3', quai: quaiTpl, hathor: ht, hathorEnabled: true });
  const cb = buildCoinbase(job.coinb1, '0001', '00000001', job.coinb2);
  const header = buildHeader({ version: job.version, prevhashStratum: job.prevhashStratum, merkleRoot: merkleRoot(cb, job.branchNatural), ntime: job.ntime, nbits: job.nbits, nonce: 1 });
  const blockHex = serializeBlock(ht, buildAuxPow({ header, coinbase: cb, baseHash: job.hathor.baseHash, merklePathDisplay: job.branchDisplay }));
  assert.equal(verifyBlock(Buffer.from(blockHex, 'hex')).powOk, false);
});

test('buildAuxPow refuses a coinbase without the commitment, and a doubled one', () => {
  const ht = parseTemplate(hathorRaw());
  const bh = baseHash(ht);
  assert.throws(() => buildAuxPow({ header: Buffer.alloc(80), coinbase: Buffer.alloc(120), baseHash: bh, merklePathDisplay: [] }), /commitment/);
  const twice = Buffer.concat([Buffer.from('Hath'), bh, Buffer.alloc(3), Buffer.from('Hath'), bh]);
  assert.throws(() => buildAuxPow({ header: Buffer.alloc(80), coinbase: twice, baseHash: bh, merklePathDisplay: [] }), /commitment/);
});

test('jobs fall back to Quai-only (tag in the region, no Hath) when Hathor is off or the path is too long', () => {
  const off = buildJob({ id: 'j4', quai: quaiTpl, hathor: null, hathorEnabled: true });
  assert.equal(off.hathorActive, false);
  const cb = buildCoinbase(off.coinb1, '0001', '01020304', off.coinb2);
  assert.equal(cb.indexOf(MAGIC), -1);
  const long = structuredClone(quaiTpl); long.merklebranch = Array(13).fill('11'.repeat(32));
  const j = buildJob({ id: 'j5', quai: long, hathor: parseTemplate(hathorRaw()), hathorEnabled: true });
  assert.equal(j.hathorActive, false, 'merkle path above 12 levels cannot be merge-mined into Hathor');
  assert.equal(j.hathorSkipReason, 'merkle-path-too-long');
});
