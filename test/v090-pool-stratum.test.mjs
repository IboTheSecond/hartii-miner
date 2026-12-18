import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { MinerApp } from '../src/app.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { PoolAccounting, PART_SCALE } from '../src/pool/accounting.mjs';
import { LmtTrancheBook } from '../src/pool/lmt.mjs';
import { checkShare } from '../src/pool/server.mjs';
import { diffToTarget, scryptHash } from '../src/lib/btc.mjs';
import { stratumClient, login, findShare } from './helpers/stratum.mjs';

const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));
const tmp = () => mkdtempSync(join(tmpdir(), 'hm-v090-p1-'));

const A = '0x0022646d0cbf8456E6f9f5a5dD6BBB9754ed30f1';
const B = '0x0004bd2675df7f120FfF0F14a31E203C449B4B81';
const C = '0x0047AA92E8eC858e848d3fC789DDA376536f2d29';
const POOL = '0x0033A4774088d0389D6068d4de12DCB0a7103752';

function mockQuai() {
  const sha = fx('quai-sha-template.json').result;
  const scrypt = fx('quai-scrypt-template.json').result;
  const calls = [];
  const quai = new QuaiClient({
    fetchImpl: async (_u, o) => {
      const b = JSON.parse(o.body);
      calls.push(b);
      if (b.method === 'quai_getBlockTemplate') {
        const rule = b.params?.[0]?.rules?.[0];
        return { ok: true, json: async () => ({ result: structuredClone(rule === 'scrypt' ? scrypt : sha) }) };
      }
      return { ok: true, json: async () => ({ result: { hash: '0x' + 'ab'.repeat(32), status: '0x1' } }) };
    },
  });
  return { quai, calls };
}

const waitFor = async (pred, ms = 5000) => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('pool DoS floor: workers cannot pin d=1e-6 below minDifficulty in pool mode or on Scrypt; LmtTrancheBook is bounded', async () => {
  const { quai } = mockQuai();
  const app = new MinerApp({
    mode: 'pool',
    poolAddress: POOL,
    host: '127.0.0.1',
    port: 0,
    scryptPort: 0,
    statusPort: null,
    quaiPollMs: 60_000,
    dataDir: tmp(),
    ledgerOpts: { syncMs: 0 },
  }, { quai });

  let cSha = null, cSc = null;
  await app.start();
  try {
    await waitFor(() => app.sha.current && app.scrypt.current);

    // 1. SHA pool worker trying d=0.000001 must be clamped up to >= minDifficulty (0.001)
    cSha = await stratumClient(app.sha.port);
    const lSha = await login(cSha, `${A}.rig1`, 'd=0.000001');
    assert.equal(lSha.authorized, true);
    const sSha = [...app.sha.sessions.values()][0];
    assert.ok(sSha.diff >= 0.001, `expected SHA pool diff >= 0.001, got ${sSha.diff}`);
    cSha.close(); cSha = null;

    // 2. Scrypt pool worker trying d=0.000001 must be clamped to a real Scrypt floor (>= 16), never clamping target to 2^256-1
    cSc = await stratumClient(app.scrypt.port);
    const lSc = await login(cSc, `${A}.scrypt1`, 'd=0.000001');
    assert.equal(lSc.authorized, true);
    const sSc = [...app.scrypt.sessions.values()][0];
    assert.ok(sSc.diff >= 16, `expected Scrypt pool diff >= 16, got ${sSc.diff}`);
    const scTarget = diffToTarget(sSc.diff, app.scrypt.diff1Bits);
    assert.ok(scTarget < (1n << 240n), 'Scrypt share target must require real PoW, never 2^256-1');

    // A random garbage submit on Scrypt at d=0.000001 must NOT get a free pass
    const job = app.scrypt.current;
    let rejectedLow = 0;
    for (let i = 1; i <= 5; i++) {
      const id = 800 + i;
      cSc.send({ id, method: 'mining.submit', params: [`${A}.scrypt1`, job.id, '00000001', job.ntime.toString(16).padStart(8, '0'), i.toString(16).padStart(8, '0')] });
      const res = await cSc.next((m) => m.id === id);
      if (res.result === false && res.error?.[0] === 23) rejectedLow++;
    }
    assert.ok(rejectedLow >= 4, `expected random Scrypt submits to fail LOW difficulty, rejectedLow=${rejectedLow}`);

    // 3. LmtTrancheBook size is bounded against tranche-flooding OOM
    const book = new LmtTrancheBook({ appliedLockByte: 0, maxTranches: 128 });
    for (let i = 0; i < 400; i++) {
      book.recordWork({ miner: `0x00${i.toString(16).padStart(38, '0')}`, lockByte: 1, height: i * 50000, diff: 1 });
    }
    assert.ok(book.tranches.size <= 128, `expected LmtTrancheBook <= 128 entries, got ${book.tranches.size}`);
  } finally {
    cSha?.close();
    cSc?.close();
    await app.stop();
  }
});

test('PPLNS O(n) startup & head-pointer window trimming: 80k-share window loads and trims in O(n) without Array.shift stalls', { timeout: 25000 }, () => {
  const dir = tmp();
  // Use an exact binary float weight (2^-15 = 1/32768) so 80,000 shares sum bit-exactly to windowWorkshares (80000 / 32768).
  // First 50,000 shares belong to A, newest 40,000 shares belong to B => inside newest 80,000: 40,000 A + 40,000 B (50% / 50%).
  const wt = 1 / 32768;
  const winN = 80_000 * wt;
  const lines = [];
  for (let i = 0; i < 90_000; i++) {
    const addr = i < 50_000 ? A : B;
    lines.push(`{"at":"2026-12-18T00:00:00.000Z","k":"share","t":${1000 + i},"lane":"sha","a":"${addr}","w":"r","d":1,"wt":${wt},"j":"1"}`);
  }
  writeFileSync(join(dir, 'shares.jsonl'), lines.join('\n') + '\n');

  const t0 = performance.now();
  const acc = new PoolAccounting({ dir, windowWorkshares: winN, poolAddress: POOL, ledgerOpts: { syncMs: 0 } });
  const loadMs = performance.now() - t0;

  // Before v0.9.0, O(n^2) Array.shift + full-file replay took ~58,000ms; O(n) tail load finishes in ~200-2500ms even under 12-way parallel load.
  assert.ok(loadMs < 10_000, `expected 80k-share PPLNS startup < 10000ms, took ${loadMs.toFixed(1)}ms`);
  const sp1 = acc.split();
  assert.equal(sp1.shares, 80_000);
  assert.ok(Math.abs(sp1.parts[A] / sp1.total - 0.5) < 1e-6, `expected A=0.5, got ${sp1.parts[A] / sp1.total}`);
  assert.ok(Math.abs(sp1.parts[B] / sp1.total - 0.5) < 1e-6, `expected B=0.5, got ${sp1.parts[B] / sp1.total}`);

  // Push 20,000 more shares for B (exercises head-pointer trimming + periodic slice compaction on an 80k window without O(n^2) Array.shift)
  const t1 = performance.now();
  for (let i = 0; i < 20_000; i++) {
    acc.recordShare({ lane: 'sha', address: B, worker: 'r', diff: 1, weight: wt, jobId: '2' });
  }
  const trimMs = performance.now() - t1;
  assert.ok(trimMs < 12_000, `expected 20k share trims + NTFS appends < 12000ms, took ${trimMs.toFixed(1)}ms`);

  const sp2 = acc.split();
  // Window now holds 20,000 A + 60,000 B => 25% A, 75% B
  assert.ok(Math.abs(sp2.parts[A] / sp2.total - 0.25) < 1e-6);
  assert.ok(Math.abs(sp2.parts[B] / sp2.total - 0.75) < 1e-6);
  assert.equal(acc.snapshot().windowShares, 80_000);
  acc.close();
});

test('multi-worker payee accuracy: shares on one socket credit the authorized address matching mining.submit worker_name', async () => {
  const { quai } = mockQuai();
  const app = new MinerApp({
    mode: 'pool',
    poolAddress: POOL,
    host: '127.0.0.1',
    port: 0,
    scrypt: false,
    statusPort: null,
    minShareDifficulty: 1e-9,
    startDifficulty: 1e-6,
    quaiPollMs: 60_000,
    dataDir: tmp(),
    ledgerOpts: { syncMs: 0 },
  }, { quai });

  let c = null;
  await app.start();
  try {
    await waitFor(() => app.sha.current);
    c = await stratumClient(app.sha.port);
    c.send({ id: 1, method: 'mining.subscribe', params: ['proxy/1.0'] });
    const sub = await c.next((m) => m.id === 1);
    const en1 = sub.result[1];

    // Authorize worker A then worker B on the SAME socket
    c.send({ id: 2, method: 'mining.authorize', params: [`${A.toLowerCase()}.rigA`, 'd=0.000001'] });
    assert.equal((await c.next((m) => m.id === 2)).result, true);
    c.send({ id: 3, method: 'mining.authorize', params: [`${B}.rigB`, 'd=0.000001'] });
    assert.equal((await c.next((m) => m.id === 3)).result, true);

    const job = app.sha.current;
    const hi = diffToTarget(1e-6, app.sha.diff1Bits);
    const lo = job.quaiTarget + 1n;
    let cursor = 0;
    const nextValid = () => {
      const s = findShare(job, en1, lo, hi, { start: cursor });
      cursor = s.next + 1;
      return s;
    };

    // Submit 2 shares as worker A and 1 share as worker B
    const s1 = nextValid();
    c.send({ id: 10, method: 'mining.submit', params: [`${A.toLowerCase()}.rigA`, job.id, s1.en2, s1.ntimeHex, s1.nonceHex] });
    assert.equal((await c.next((m) => m.id === 10)).result, true);

    const s2 = nextValid();
    c.send({ id: 11, method: 'mining.submit', params: [`${A}.rigA`, job.id, s2.en2, s2.ntimeHex, s2.nonceHex] });
    assert.equal((await c.next((m) => m.id === 11)).result, true);

    const s3 = nextValid();
    c.send({ id: 12, method: 'mining.submit', params: [`${B}.rigB`, job.id, s3.en2, s3.ntimeHex, s3.nonceHex] });
    assert.equal((await c.next((m) => m.id === 12)).result, true);

    // Submit 1 share as unauthorized worker C -> must be refused with code 24 and never credited
    const s4 = nextValid();
    c.send({ id: 13, method: 'mining.submit', params: [`${C}.rigC`, job.id, s4.en2, s4.ntimeHex, s4.nonceHex] });
    const unauth = await c.next((m) => m.id === 13);
    assert.equal(unauth.result, false);
    assert.equal(unauth.error?.[0], 24);

    const sp = app.pool.split();
    assert.equal(sp.shares, 3);
    assert.equal(sp.parts[C], undefined);
    assert.ok(sp.parts[A] > 0, 'A must be credited for its 2 shares, not overwritten by B');
    assert.ok(sp.parts[B] > 0, 'B must be credited for its 1 share');
    assert.ok(Math.abs((sp.parts[A] / sp.total) - (2 / 3)) < 1e-6, `expected A ~ 2/3, got ${sp.parts[A] / sp.total}`);
    assert.ok(Math.abs((sp.parts[B] / sp.total) - (1 / 3)) < 1e-6, `expected B ~ 1/3, got ${sp.parts[B] / sp.total}`);
  } finally {
    c?.close();
    await app.stop();
  }
});

test('Scrypt lane protocol: Litecoin KAT, ASIC-safe startDifficulty (>= 16384), no BIP320 version-rolling on Scrypt, target hit submits via quai_submitScryptBlock', async () => {
  // 1. Litecoin block 29255 Scrypt PoW KAT vector
  const ltc29255 = Buffer.from('01000000f615f7ce3b4fc6b8f61e8f89aedb1d0852507650533a9e3b10b9bbcc30639f279fcaa86746e1ef52d3edb3c4ad8259920d509bd073605c9bf1d59983752a6b06b817bb4ea78e011d012d59d4', 'hex');
  const ltcHash = Buffer.from(scryptHash(ltc29255)).reverse().toString('hex');
  assert.equal(ltcHash, '0000000110c8357966576df46f3b802ca897deb7ad18b12f1c24ecff6386ebd9');

  // 2. Default Scrypt startDifficulty must keep a 9.5 GH/s Antminer L7 well under 200 msg/s (< 20 shares/s)
  const defaultApp = new MinerApp({ quaiAddress: A, dryRun: true, host: '127.0.0.1', port: 0, scryptPort: 0, kawpow: false });
  assert.ok(defaultApp.scrypt.startDifficulty >= 16384, `expected scrypt startDifficulty >= 16384, got ${defaultApp.scrypt.startDifficulty}`);
  const l7InitialSharesPerSec = 9.5e9 / (defaultApp.scrypt.startDifficulty * 65536);
  assert.ok(l7InitialSharesPerSec < 20, `Antminer L7 initial share rate must be < 20/s (200 msg/s cap), got ${l7InitialSharesPerSec}`);

  // 3. Scrypt refuses BIP320 version-rolling while SHA grants 0x1fffe000; Scrypt target hit submits unrolled header to quai_submitScryptBlock
  const { quai, calls } = mockQuai();
  const scryptEasyQuai = new QuaiClient({
    fetchImpl: async (u, o) => {
      const b = JSON.parse(o.body);
      calls.push(b);
      if (b.method === 'quai_getBlockTemplate') {
        const rule = b.params?.[0]?.rules?.[0];
        const tpl = structuredClone(fx(rule === 'scrypt' ? 'quai-scrypt-template.json' : 'quai-sha-template.json').result);
        if (rule === 'scrypt') tpl.target = 'ff'.repeat(32); // every Scrypt hash is a chain target hit
        return { ok: true, json: async () => ({ result: tpl }) };
      }
      return { ok: true, json: async () => ({ result: { hash: '0x' + 'cd'.repeat(32), status: '0x1' } }) };
    },
  });

  const d = tmp();
  const app = new MinerApp({
    quaiAddress: A,
    host: '127.0.0.1',
    port: 0,
    scryptPort: 0,
    kawpow: false,
    scryptMinDifficulty: 1e-6,
    scryptStartDifficulty: 1e-6,
    quaiPollMs: 60_000,
    proofsFile: join(d, 'proofs.jsonl'),
    guardFile: join(d, 'guard.json'),
  }, { quai: scryptEasyQuai, prices: { peek: () => ({}) } });

  let cSha = null, cSc = null;
  await app.start();
  try {
    await waitFor(() => app.sha.current && app.scrypt.current);

    // SHA grants BIP320 version-rolling
    cSha = await stratumClient(app.sha.port);
    cSha.send({ id: 1, method: 'mining.configure', params: [['version-rolling'], { 'version-rolling.mask': 'ffffffff' }] });
    const cfgSha = await cSha.next((m) => m.id === 1);
    assert.equal(cfgSha.result['version-rolling'], true);
    assert.equal(cfgSha.result['version-rolling.mask'], '1fffe000');
    cSha.close(); cSha = null;

    // Scrypt MUST refuse BIP320 version-rolling (go-quai signs the full Scrypt version)
    cSc = await stratumClient(app.scrypt.port);
    cSc.send({ id: 1, method: 'mining.configure', params: [['version-rolling'], { 'version-rolling.mask': 'ffffffff' }] });
    const cfgSc = await cSc.next((m) => m.id === 1);
    assert.equal(cfgSc.result['version-rolling'], false);

    cSc.send({ id: 2, method: 'mining.subscribe', params: ['scrypt-asic/1.0'] });
    const sub = await cSc.next((m) => m.id === 2);
    cSc.send({ id: 3, method: 'mining.authorize', params: [`${A}.l7`, 'x'] });
    await cSc.next((m) => m.id === 3);
    const notify = (await cSc.next((m) => m.method === 'mining.notify')).params;

    // Submit WITH a 6th version-bits argument '1fffe000' -> Scrypt server must ignore it and keep job.version unrolled!
    const job = app.scrypt.current;
    const expectedUnrolled = checkShare(job, { en1: sub.result[1], en2: '00000001', ntime: job.ntime, nonce: 7, versionBits: null }, 0, 'scrypt');
    cSc.send({ id: 4, method: 'mining.submit', params: [`${A}.l7`, notify[0], '00000001', notify[7], '00000007', '1fffe000'] });
    const subRes = await cSc.next((m) => m.id === 4);
    assert.equal(subRes.result, true);
    await new Promise((r) => setTimeout(r, 150));

    const submitCall = calls.find((x) => x.method === 'quai_submitScryptBlock');
    assert.ok(submitCall, 'expected quai_submitScryptBlock call');
    const submittedHeaderVersion = Buffer.from(submitCall.params[0].slice(2, 10), 'hex').readUInt32LE(0);
    assert.equal(submittedHeaderVersion, job.version, 'submitted Scrypt header version must match unrolled job.version');
    assert.equal(submittedHeaderVersion, expectedUnrolled.version);
  } finally {
    cSha?.close();
    cSc?.close();
    await app.stop();
  }
});
