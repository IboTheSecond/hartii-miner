import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, HARTII_HATHOR_ADDRESS } from '../src/constants.mjs';
import { keccak256 } from '../src/lib/keccak.mjs';
import * as rewardsMod from '../src/quai/rewards.mjs';
import { LmtTrancheBook, WEI } from '../src/pool/lmt.mjs';
import * as advisorMod from '../src/quai/ledger-advisor.mjs';
const { parseCoinbaseEtx, LOCKUP_BLOCKS } = rewardsMod;
const { verifyUnlockDeskCode, COINBASE_MATURITY_BLOCKS } = advisorMod;
import { QuaiClient } from '../src/quai/client.mjs';
import { HathorClient, quaiTag } from '../src/hathor/client.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { findRewards, buildReport, renderText, fmtQuai } from '../scripts/quai-payouts.mjs';
import { listBlocks } from '../scripts/hathor-payouts.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'hm-v090-m-'));
const A = '0x0022646d0cbf8456E6f9f5a5dD6BBB9754ed30f1';
const B = '0x0004bd2675df7f120FfF0F14a31E203C449B4B81';
const STRANGER = '0x0047AA92E8eC858e848d3fC789DDA376536f2d29';
const POOL = '0x0033A4774088d0389D6068d4de12DCB0a7103752';

const plainEtx = (hash, to, value, lock = 0) => ({
  etxType: '0x1',
  input: '0x' + lock.toString(16).padStart(2, '0') + hash.slice(2),
  to,
  value: '0x' + BigInt(value).toString(16),
});

const contractEtx = (hash, to, contract, value, lock = 3, delegate = null) => ({
  etxType: '0x1',
  input: '0x'
    + lock.toString(16).padStart(2, '0')
    + contract.replace(/^0x/i, '')
    + (delegate ? delegate.replace(/^0x/i, '') : '')
    + hash.slice(2),
  to,
  value: '0x' + BigInt(value).toString(16),
});

const DESK = '0x0073d63dF79E11AF570C08E83ac7F59d995582bF';

test('quai-payouts >4000-block cutoff: scans around each round height so 600 rounds across 6000 blocks resolve, and unscanned rounds are never labelled not-found', async () => {
  // 600 rounds spaced 10 blocks apart (100,000 .. 105,990 => 6,000-block span > 4000!)
  const rounds = [];
  const blocks = new Map();
  for (let i = 0; i < 600; i++) {
    const height = 100_000 + i * 10;
    const hash = '0x' + (i + 1).toString(16).padStart(64, '0');
    rounds.push({
      k: 'round',
      id: `r-${i}`,
      hash,
      height,
      coinbase: POOL,
      feePercent: 1,
      total: 1_000_000,
      parts: { [A]: 1_000_000 },
    });
    // Reward ETX lands at height + 4 (go-quai NewWorkSharesInclusionDepth)
    blocks.set(height + 4, [plainEtx(hash, POOL, 6n * WEI, 0)]);
  }

  const tip = 106_500;
  const call = async (m, p) => {
    if (m === 'quai_blockNumber') return '0x' + tip.toString(16);
    if (m === 'quai_getCoinbaseTxForWorkShareHash') throw new Error('not indexed');
    if (m === 'quai_getBlockByNumber') return { outboundEtxs: blocks.get(parseInt(p[0], 16)) || [] };
    throw new Error('unexpected ' + m);
  };

  // 1. With default maxBlocks=4000, per-round stop-on-hit scans 600 * 4 = 2400 blocks and resolves all 600 rounds in ONE run!
  const r1 = await findRewards({ rounds, call, lookahead: 32, maxBlocks: 4000 });
  assert.equal(r1.found.size, 600, `expected all 600 rounds resolved across 6000-block history, got ${r1.found.size}`);
  assert.ok(r1.scanned <= 2500, `expected <= 2500 blocks scanned, scanned=${r1.scanned}`);

  // 2. When maxBlocks cap is hit mid-scan (e.g. maxBlocks=400), unreached rounds are labelled 'unscanned' (NEVER 'not-found') and a second run with dir cache completes 600/600!
  const cacheDir = tmp();
  const p1 = await findRewards({ rounds, call, lookahead: 32, maxBlocks: 1200, dir: cacheDir });
  assert.equal(p1.found.size, 300);
  const rep1 = buildReport({ rounds, found: p1.found, tip, lookahead: 32 });
  assert.equal(rep1.unresolved.length, 300);
  assert.ok(rep1.unresolved.every((u) => u.state === 'unscanned'), 'unreached rounds must be state="unscanned", never "not-found"');

  const p2 = await findRewards({ rounds, call, lookahead: 32, maxBlocks: 1600, dir: cacheDir });
  assert.equal(p2.found.size, 600, 'second run reloads cached rewards.jsonl and finishes remaining unscanned rounds');
});

test('quai-payouts recipient check & lockup ETXs: refuses wrong-payee ETXs, credits plain-lock bonus, and flags 53/73-byte contract-locked ETXs honestly', () => {
  const hWrong = '0x' + 'a1'.repeat(32);
  const hPlainLock3 = '0x' + 'a2'.repeat(32);
  const hDeskLock3 = '0x' + 'a3'.repeat(32);
  const hDelegated = '0x' + 'a4'.repeat(32);

  // 1. parseCoinbaseEtx parses 33, 53, and 73-byte inputs
  const p53 = parseCoinbaseEtx(contractEtx(hDeskLock3, POOL, DESK, 6n * WEI, 3));
  assert.ok(p53, '53-byte contract ETX must parse');
  assert.equal(p53.lock, 3);
  assert.equal(p53.contract.toLowerCase(), DESK.toLowerCase());
  assert.equal(p53.delegate, null);
  assert.equal(p53.hash, hDeskLock3);

  const p73 = parseCoinbaseEtx(contractEtx(hDelegated, POOL, DESK, 6n * WEI, 2, B));
  assert.ok(p73, '73-byte delegated contract ETX must parse');
  assert.equal(p73.lock, 2);
  assert.equal(p73.contract.toLowerCase(), DESK.toLowerCase());
  assert.equal(p73.delegate.toLowerCase(), B.toLowerCase());
  assert.equal(p73.hash, hDelegated);

  // 2. Build report with:
  //    - round 1: ETX paid to STRANGER instead of POOL -> wrong-payee (0 owed!)
  //    - round 2: plain lock=3 ETX at block 11,667,000 for 6 QUAI -> splits protocol redeem-height credited value (6.849660 QUAI), not raw 6 QUAI!
  //    - round 3: contract-locked ETX under DESK -> unresolved 'locked-in-contract' (not paid from plain EOA float)
  const blockH = 11_667_000;
  const rounds = [
    { id: 'r-wrong', hash: hWrong, height: blockH - 4, coinbase: POOL, feePercent: 1, total: 100, parts: { [A]: 100 } },
    { id: 'r-plain3', hash: hPlainLock3, height: blockH - 4, coinbase: POOL, feePercent: 1, total: 100, parts: { [B]: 100 } },
    { id: 'r-desk3', hash: hDeskLock3, height: blockH - 4, coinbase: POOL, feePercent: 1, total: 100, parts: { [A]: 100 } },
  ];

  const found = new Map([
    [hWrong, { value: 6n * WEI, lock: 0, blockNumber: blockH, to: STRANGER, contract: null, via: 'scan' }],
    [hPlainLock3, { value: 6n * WEI, lock: 3, blockNumber: blockH, to: POOL.toLowerCase(), contract: null, via: 'scan' }],
    [hDeskLock3, { value: 6n * WEI, lock: 3, blockNumber: blockH, to: POOL, contract: DESK, via: 'scan' }],
  ]);

  const rep = buildReport({ rounds, found, tip: blockH + LOCKUP_BLOCKS[3] + 10 });

  // Wrong-payee round must NOT pay A
  const wrongEntry = rep.unresolved.find((u) => u.id === 'r-wrong');
  assert.ok(wrongEntry, 'wrong-payee round must be in unresolved');
  assert.equal(wrongEntry.state, 'wrong-payee');
  const rowA = rep.rows.find((r) => r.address.toLowerCase() === A.toLowerCase());
  assert.equal(rowA?.owedWei ?? 0n, 0n, 'wrong-payee and contract-locked rounds must not create plain EOA owedWei');

  // Contract-locked round must be surfaced as locked-in-contract
  const deskEntry = rep.unresolved.find((u) => u.id === 'r-desk3');
  assert.ok(deskEntry, 'contract-locked round must be in unresolved');
  assert.equal(deskEntry.state, 'locked-in-contract');
  assert.equal(deskEntry.contract.toLowerCase(), DESK.toLowerCase());

  // Plain lock-3 round splits 6.849660 QUAI (99% to B = 6.7811634 QUAI)
  assert.equal(typeof rewardsMod.creditedCoinbaseWei, 'function');
  const expectedCredited = rewardsMod.creditedCoinbaseWei(6n * WEI, 3, blockH);
  assert.equal(fmtQuai(expectedCredited), '6.849660');
  const rowB = rep.rows.find((r) => r.address.toLowerCase() === B.toLowerCase());
  assert.ok(rowB, 'plain lock-3 miner B must have an owed row');
  assert.equal(rowB.owedWei, (expectedCredited * 99n) / 100n);
  assert.equal(rowB.redeemableQuai, rowB.owedQuai);

  const txt = renderText(rep);
  assert.match(txt, /wrong-payee/i);
  assert.match(txt, /locked-in-contract/i);
});

test('hathor-payouts: accepts DEFAULTS.hathorNode array without comma-URL crash and fails over to node2', async () => {
  const seenUrls = [];
  const hist = { has_next: false, history: [{ tx_id: 'txabc', timestamp: 500, version: 3 }] };
  const tagB64 = quaiTag(A).toString('base64');
  const fakeFetch = async (url) => {
    seenUrls.push(url);
    assert.ok(!url.includes(','), `URL must never contain concatenated array comma: ${url}`);
    if (url.includes('/address/history')) return { ok: true, json: async () => hist };
    if (url.startsWith('https://node1.mainnet.hathor.network')) return { ok: false, status: 503, json: async () => ({}) };
    if (url === 'https://node2.mainnet.hathor.network/v1a/transaction?id=txabc') {
      return {
        ok: true,
        json: async () => ({
          tx: {
            outputs: [{ value: 6400, token_data: 0, decoded: { address: HARTII_HATHOR_ADDRESS } }],
            data: tagB64,
          },
        }),
      };
    }
    throw new Error(`unexpected URL ${url}`);
  };

  const blocks = await listBlocks({
    address: HARTII_HATHOR_ADDRESS,
    explorer: DEFAULTS.hathorExplorer,
    node: DEFAULTS.hathorNode,
    fetchImpl: fakeFetch,
  });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].htr, 64);
  assert.equal(blocks[0].tag, A.toLowerCase());
  assert.ok(seenUrls.some((u) => u.startsWith('https://node1.mainnet.hathor.network/v1a/transaction')));
  assert.ok(seenUrls.some((u) => u.startsWith('https://node2.mainnet.hathor.network/v1a/transaction')));
});

test('LmtTrancheBook uses plain redeem-height bonus when no deskAddress is configured and desk mint-height bonus when deskAddress is set', () => {
  const H = 11_667_000;
  const plainBook = new LmtTrancheBook({ deskAddress: null, appliedLockByte: 3, epochBlocks: 50000 });
  const plainTranche = plainBook.recordWork({ miner: A, lockByte: 3, height: H, baseRewardWei: 6n * WEI, quaiAccepted: true });
  assert.equal(plainTranche.bonusBps, 1416, 'plain node lock (no contract) must use redeem-height bonus (1416 bps)');
  const plainSummary = plainBook.summary([{ authorized: true, lockByte: 3, worker: 'r1', address: A }], H);
  assert.equal(plainSummary.layout, 'plain');
  assert.equal(plainSummary.lockedWorkers[0].bonusBps, 1416);

  const deskBook = new LmtTrancheBook({ deskAddress: DESK, appliedLockByte: 3, epochBlocks: 50000 });
  const deskTranche = deskBook.recordWork({ miner: A, lockByte: 3, height: H, baseRewardWei: 6n * WEI, quaiAccepted: true });
  assert.equal(deskTranche.bonusBps, 2002, 'desk contract lock must use mint-height bonus (2002 bps)');
  const deskSummary = deskBook.summary([{ authorized: true, lockByte: 3, worker: 'r1', address: A }], H);
  assert.equal(deskSummary.layout, 'desk');
  assert.equal(deskSummary.lockedWorkers[0].bonusBps, 2002);
});

test('UnlockDesk code hash & byte-0 guard: rejects arbitrary non-UnlockDesk stubs and refuses/warns lockByte=0 with live UnlockDesk v2 0x0073d63dF79E11AF570C08E83ac7F59d995582bF', async () => {
  assert.equal(advisorMod.LIVE_UNLOCK_DESK_ADDRESS, DESK);
  assert.equal(COINBASE_MATURITY_BLOCKS, 241_920, 'COINBASE_MATURITY_BLOCKS must match go-quai ConversionLockPeriod (241,920)');

  // 1. validateLockupContractConfig refuses lockByte=0 whenever a lockup contract address is set
  assert.equal(typeof advisorMod.validateLockupContractConfig, 'function');
  const badZero = advisorMod.validateLockupContractConfig({ lockupContract: DESK, lockByte: 0 });
  assert.equal(badZero.ok, false);
  assert.match(badZero.reason, /lockByte=0|--node\.coinbase-lockup/i);

  const goodLock3 = advisorMod.validateLockupContractConfig({ lockupContract: DESK, lockByte: 3 });
  assert.equal(goodLock3.ok, true);

  // 2. Arbitrary non-UnlockDesk 18-byte contract stub must be REJECTED by verifyUnlockDeskCode
  const makeQuaiCode = (codeHex) => new QuaiClient({
    fetchImpl: async () => ({ ok: true, json: async () => ({ result: codeHex }) }),
  });
  const stubRes = await verifyUnlockDeskCode(makeQuaiCode('0x608060405234801561001057600080fd5b50'), DESK);
  assert.equal(stubRes.ok, false);
  assert.equal(stubRes.status, 'unknown-contract');

  // 3. Matching pinned bytecode hash succeeds when lockByte is valid (1..3), and REFUSES when lockByte === 0!
  const fakeValidDeskBytes = Buffer.alloc(12466, 0xfe);
  const fakeHash = '0x' + keccak256(fakeValidDeskBytes).toString('hex');
  const allowed = new Set([...(advisorMod.KNOWN_UNLOCK_DESK_CODE_HASHES || []), fakeHash]);

  const zeroWithDesk = await verifyUnlockDeskCode(
    makeQuaiCode('0x' + fakeValidDeskBytes.toString('hex')),
    DESK,
    { lockByte: 0, allowedCodeHashes: allowed },
  );
  assert.equal(zeroWithDesk.ok, false);
  assert.equal(zeroWithDesk.status, 'lock-byte-zero');

  const validWithLock3 = await verifyUnlockDeskCode(
    makeQuaiCode('0x' + fakeValidDeskBytes.toString('hex')),
    DESK,
    { lockByte: 3, allowedCodeHashes: allowed },
  );
  assert.equal(validWithLock3.ok, true);
  assert.equal(validWithLock3.status, 'unlockdesk');

  // 4. runDoctor warns/fails explicitly when unlockDesk is set with nodeLockByte=0
  const docZero = await runDoctor(
    { quaiAddress: A, host: '127.0.0.1', port: 0, scrypt: false, kawpow: false, hathor: false, unlockDesk: DESK, nodeLockByte: 0, dryRun: false },
    {
      quai: new QuaiClient({
        fetchImpl: async (_u, o) => {
          const b = JSON.parse(o.body);
          if (b.method === 'quai_getCode') return { ok: true, json: async () => ({ result: '0x' + fakeValidDeskBytes.toString('hex') }) };
          throw new Error('offline');
        },
      }),
      hathor: new HathorClient({ fetchImpl: async () => { throw new Error('unused'); } }),
      portProbe: async () => null,
      allowedDeskCodeHashes: allowed,
    },
  );
  const lockByteCheck = docZero.checks.find((c) => /lock byte/i.test(c.name));
  assert.ok(lockByteCheck, 'doctor must emit an UnlockDesk lock byte check when unlockDesk is configured');
  assert.ok(lockByteCheck.status === 'fail' || lockByteCheck.status === 'warn');
  assert.match(lockByteCheck.detail, /nodeLockByte|lockByte=0|coinbase-lockup/i);
});
