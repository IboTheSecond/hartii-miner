import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { discoverNativeShaBin } from '../src/sha256d-worker.mjs';
import { keccak256 } from '../src/lib/keccak.mjs';
import { verifyUnlockDeskCode, evaluateLedgerChoice, evaluateTrancheGasEfficiency, MIN_GAS_EFFICIENT_FACE_QUAI, KNOWN_UNLOCK_DESK_CODE_HASHES } from '../src/quai/ledger-advisor.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { HathorClient } from '../src/hathor/client.mjs';

const BTC_119995_HDR = '0100000065f6824da5fea0126185fa7e21ee3844f6aeb337c2844bfea00c00000000000015c07558b59f34d5d20728b7913378ba2eb2402d0c99b5c7c95fcc8018e6e0726ea6b44dacb5001b11a5f248';
const BTC_119995_NONCE = 0x48f2a511;
const BTC_119995_HASH = '0000000000004e0ffc9f70faefd335c610b51518e72379a57fe08873ee653d87';

function runWorkerScan(envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('../src/sha256d-worker.mjs', import.meta.url), {
      env: { ...process.env, ...envOverrides },
    });
    const shares = [];
    let hashes = 0;
    w.on('error', reject);
    w.on('message', (m) => {
      if (m.type === 'hashes') hashes += m.count;
      else if (m.type === 'share') shares.push(m);
      else if (m.type === 'exhausted') {
        w.terminate().then(() => resolve({ shares, hashes }), reject);
      }
    });
    w.postMessage({
      type: 'job',
      jobKey: 'btc-119995',
      header: BTC_119995_HDR,
      target: '0x000000000000ffff000000000000000000000000000000000000000000000000',
      start: BTC_119995_NONCE - 35,
      end: BTC_119995_NONCE + 40,
    });
  });
}

test('v0.7.0: sha256d-worker finds Bitcoin Block #119995 identically across native hartii-sha and JS fallback', async () => {
  const jsRes = await runWorkerScan({ HARTII_SHA_BIN: 'off' });
  assert.equal(jsRes.hashes, 75);
  assert.equal(jsRes.shares.length, 1);
  assert.equal(jsRes.shares[0].nonce, BTC_119995_NONCE);
  assert.equal(jsRes.shares[0].hash, BTC_119995_HASH);

  if (discoverNativeShaBin()) {
    const nativeRes = await runWorkerScan();
    assert.deepEqual(nativeRes, jsRes, 'native hartii-sha worker must match JS fallback bit-for-bit');
  }
});

test('v0.7.0: verifyUnlockDeskCode and runDoctor block empty-bytecode UnlockDesk addresses (go-quai burn guard)', async () => {
  const shaTpl = JSON.parse(readFileSync(new URL('../src/fixtures/quai-sha-template.json', import.meta.url), 'utf8')).result;
  const htrTpl = JSON.parse(readFileSync(new URL('../src/fixtures/hathor-template.json', import.meta.url), 'utf8'));

  const makeQuai = (codeHex) => new QuaiClient({
    fetchImpl: async (_u, o) => {
      const b = JSON.parse(o.body);
      if (b.method === 'quai_getCode') return { ok: true, json: async () => ({ result: codeHex }) };
      return { ok: true, json: async () => ({ result: shaTpl }) };
    },
  });
  const hathor = new HathorClient({ fetchImpl: async () => ({ ok: true, json: async () => htrTpl }) });

  const deskAddr = '0x0060b2Fb609dDd55420487886D66FdC741d5677C';
  const userAddr = '0x001a2B3c4D5e6F708192a3B4c5D6e7F8091a2B3c';

  // 1. Empty 0x bytecode must FAIL
  const emptyCheck = await verifyUnlockDeskCode(makeQuai('0x'), deskAddr);
  assert.equal(emptyCheck.ok, false);
  assert.match(emptyCheck.reason, /NO deployed bytecode/);

  const docFail = await runDoctor(
    { quaiAddress: userAddr, host: '127.0.0.1', port: 0, scrypt: false, kawpow: false, hathor: false, unlockDesk: deskAddr },
    { quai: makeQuai('0x'), hathor, portProbe: async () => null },
  );
  assert.equal(docFail.ok, false);
  assert.equal(docFail.checks.find((c) => c.name === 'UnlockDesk contract')?.status, 'fail');

  // 2. Arbitrary non-UnlockDesk stub must FAIL (prevents locking rewards in an unrelated contract)
  const stubCheck = await verifyUnlockDeskCode(makeQuai('0x608060405234801561001057600080fd5b50'), deskAddr);
  assert.equal(stubCheck.ok, false);
  assert.equal(stubCheck.status, 'unknown-contract');

  // 3. Verified UnlockDesk bytecode hash + valid nodeLockByte 3 must PASS
  const validCode = Buffer.alloc(12466, 0x5b);
  const validHash = '0x' + keccak256(validCode).toString('hex');
  const allowed = new Set([...KNOWN_UNLOCK_DESK_CODE_HASHES, validHash]);
  const deployedCheck = await verifyUnlockDeskCode(makeQuai('0x' + validCode.toString('hex')), deskAddr, { lockByte: 3, allowedCodeHashes: allowed });
  assert.equal(deployedCheck.ok, true);
  assert.equal(deployedCheck.codeBytes, 12466);

  const docOk = await runDoctor(
    { quaiAddress: userAddr, host: '127.0.0.1', port: 0, scrypt: false, kawpow: false, hathor: false, unlockDesk: deskAddr, nodeLockByte: 3 },
    { quai: makeQuai('0x' + validCode.toString('hex')), hathor, portProbe: async () => null, allowedDeskCodeHashes: allowed },
  );
  assert.equal(docOk.checks.find((c) => c.name === 'UnlockDesk contract')?.status, 'ok');
  assert.equal(docOk.checks.find((c) => c.name === 'UnlockDesk lock byte')?.status, 'ok');
});

test('v0.7.0: evaluateLedgerChoice & evaluateTrancheGasEfficiency model Cyprus-1 gas floor, qit truncation, and Lock-3 LMT uplift', () => {
  // Small tranche (< 1000 QUAI face) triggers gas-efficiency warning at 40,500 gwei
  const tiny = evaluateTrancheGasEfficiency({ baseQuai: 200, lockByte: 3, mintHeight: 11_621_711, discountBps: 700, gasPriceGwei: 40_500 });
  assert.ok(tiny.faceQuai < MIN_GAS_EFFICIENT_FACE_QUAI);
  assert.equal(tiny.gasEfficient, false);
  assert.match(tiny.warning, /gas-efficiency floor/);

  // Epoch batch (5,000 QUAI base -> ~6,003 QUAI face) at 7% discount beats unlocked QUAI & Qi conversion cleanly
  const choice = evaluateLedgerChoice({
    workshareQuai: 6.24,
    workshareQiFloat: 0.0329, // floors to 32 qit (0.032 Qi), losing ~2.74% to whole-qit truncation
    quaiPerQiExchange: 189.0,
    conversionFlowQuai: 100,
    mintHeight: 11_621_711,
    deskDiscountBps: 700,
    batchBaseQuai: 5000,
    gasPriceGwei: 40_500,
  });
  assert.equal(choice.recommended, 'lmt-lock3-instant');
  assert.equal(choice.qiConvert.wholeQit, 32);
  assert.ok(choice.qiConvert.qitTruncationLossBps > 200);
  assert.ok(choice.lmtLock3Instant.deltaBps > 1050, `expected > +10.5% net LMT gain, got ${choice.lmtLock3Instant.deltaBps} bps`);
  assert.equal(choice.lmtLock3Instant.waitDays, 0);
  assert.ok(choice.qiConvert.waitDays > choice.quaiUnlocked.waitDays);
});
