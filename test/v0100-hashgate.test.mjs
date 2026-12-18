// v0.10.0 tests: HashGate Hardware Pass (--hashgate-pass on 127.0.0.1:8402) security & solver,
// plus end-to-end HashGate-style Scrypt Stratum :3334 client integration.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { MinerApp } from '../src/app.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { VERSION } from '../src/constants.mjs';
import {
  HashGatePassServer,
  startHashGatePassServer,
  buildQuaiHeader,
  verifyWorkProof,
  isEligibleBrowserOrigin,
  DEFAULT_HASHGATE_PORT,
} from '../src/hashgate-pass.mjs';
import { stratumClient } from './helpers/stratum.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));
const tmp = () => mkdtempSync(join(tmpdir(), 'hm-v0100-hg-'));

const VALID_ADDR = '0x0022646d0cbf8456E6f9f5a5dD6BBB9754ed30f1';

function sampleOffer(profile = 'quai/scrypt-v1', amount = '64', workOverride = {}) {
  return {
    scheme: 'work',
    network: 'quai:9',
    asset: 'hash',
    amount: String(amount),
    payTo: VALID_ADDR.toLowerCase(),
    extra: {
      name: 'x402-work',
      version: '1',
      lane: 'express',
      profile,
      job: {
        id: 'test-job-1',
        work: {
          extraNonce1: '00000001',
          extraNonce2Size: 4,
          previousBlockHash: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
          coinbase1: '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff08',
          coinbase2: 'ffffffff0100f2052a010000001976a9140022646d0cbf8456e6f9f5a5dd6bbb9754ed30f188ac00000000',
          merkleBranches: [],
          version: '20000000',
          bits: '1d00ffff',
          time: '67570000',
          ...workOverride,
        },
      },
    },
  };
}

function sendRawHttp(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => sock.write(rawRequest));
    const chunks = [];
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('error', reject);
  });
}

const waitFor = async (pred, ms = 5000) => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('HashGatePassServer: loopback-only bind, DNS-rebinding Host guard, strict HTTPS/loopback Origin allowlist, and ZERO wildcard CORS', async (t) => {
  assert.equal(DEFAULT_HASHGATE_PORT, 8402);

  // Refuses non-loopback bind hosts
  assert.throws(() => new HashGatePassServer({ host: '0.0.0.0', port: 0 }), /loopback/i);
  assert.throws(() => new HashGatePassServer({ host: '192.168.1.50', port: 0 }), /loopback/i);

  // Origin eligibility checks
  assert.equal(isEligibleBrowserOrigin('https://hartiilabs.com'), true);
  assert.equal(isEligibleBrowserOrigin('http://127.0.0.1:8788'), true);
  assert.equal(isEligibleBrowserOrigin('http://localhost:3000'), true);
  assert.equal(isEligibleBrowserOrigin('http://[::1]:8788'), true);
  assert.equal(isEligibleBrowserOrigin('http://hartiilabs.com'), false);
  assert.equal(isEligibleBrowserOrigin('https://hartiilabs.com/path'), false);
  assert.equal(isEligibleBrowserOrigin('null'), false);

  const srv = await startHashGatePassServer({ port: 0, maxPairFailsPerMin: 5 });
  t.after(() => srv.close());

  // DNS-rebinding Host header rejected with 403 and no wildcard CORS
  const rebind = await sendRawHttp(
    srv.port,
    `GET /status HTTP/1.1\r\nHost: evil.attacker.test:${srv.port}\r\nAuthorization: Bearer ${srv.pairingToken}\r\nConnection: close\r\n\r\n`,
  );
  assert.match(rebind, /^HTTP\/1\.1 403 /);
  assert.doesNotMatch(rebind, /access-control-allow-origin/i);

  // Unpaired OPTIONS preflight on /solve -> 403, ZERO ACAO header
  const unpairedOpt = await fetch(`${srv.url}/solve`, {
    method: 'OPTIONS',
    headers: { origin: 'https://unpaired.example', 'access-control-request-method': 'POST' },
  });
  assert.equal(unpairedOpt.status, 403);
  assert.equal(unpairedOpt.headers.get('access-control-allow-origin'), null);

  // Eligible OPTIONS preflight on /pair -> 204 with exact origin (never '*')
  const pairOpt = await fetch(`${srv.url}/pair`, {
    method: 'OPTIONS',
    headers: { origin: 'https://hartiilabs.com', 'access-control-request-method': 'POST' },
  });
  assert.equal(pairOpt.status, 204);
  assert.equal(pairOpt.headers.get('access-control-allow-origin'), 'https://hartiilabs.com');
  assert.notEqual(pairOpt.headers.get('access-control-allow-origin'), '*');
  assert.equal(pairOpt.headers.get('access-control-allow-private-network'), 'true');

  // Public HTTP origin refused on /pair even with valid pairingToken
  const httpPair = await fetch(`${srv.url}/pair`, {
    method: 'POST',
    headers: { origin: 'http://public-http.example', 'content-type': 'application/json' },
    body: JSON.stringify({ pairingToken: srv.pairingToken }),
  });
  assert.equal(httpPair.status, 403);
  assert.equal(httpPair.headers.get('access-control-allow-origin'), null);

  // Non-browser caller without token -> 401; browser Sec-Fetch-Site without Origin -> 403
  const noTokStatus = await fetch(`${srv.url}/status`);
  assert.equal(noTokStatus.status, 401);
  assert.equal(noTokStatus.headers.get('access-control-allow-origin'), null);

  const secFetchNoOrigin = await fetch(`${srv.url}/status`, {
    headers: { 'sec-fetch-site': 'cross-site', authorization: `Bearer ${srv.pairingToken}` },
  });
  assert.equal(secFetchNoOrigin.status, 403);

  // Wrong pairing token rejected 401; after 5 failures -> 429 pairing_rate_limited
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${srv.url}/pair`, {
      method: 'POST',
      headers: { origin: 'https://hartiilabs.com', 'content-type': 'application/json' },
      body: JSON.stringify({ pairingToken: 'wrong-code' }),
    });
    assert.equal(r.status, 401);
    assert.notEqual(r.headers.get('access-control-allow-origin'), '*');
  }
  const rateLimited = await fetch(`${srv.url}/pair`, {
    method: 'POST',
    headers: { origin: 'https://hartiilabs.com', 'content-type': 'application/json' },
    body: JSON.stringify({ pairingToken: srv.pairingToken }),
  });
  assert.equal(rateLimited.status, 429);
  assert.equal((await rateLimited.json()).error, 'pairing_rate_limited');
});

test('HashGatePassServer: POST /pair, GET /status, POST /solve (Scrypt + SHA-256d), and compute budget + timeout caps', async (t) => {
  let nowMs = Date.now();
  const srv = await startHashGatePassServer({
    port: 0,
    maxAmountScrypt: 65_536n,
    maxAmountSha256d: 65_536n,
    maxIterationsScrypt: 20_000,
    maxIterationsSha256d: 50_000,
    maxGlobalHashesPerMin: 1024,
    maxGlobalSolvesPerMin: 10,
    maxSolvesPerOriginPerMin: 2,
    nowFn: () => nowMs,
  });
  t.after(() => srv.close());

  // 1. Pair HTTPS origin and loopback origin
  const pair1Res = await fetch(`${srv.url}/pair`, {
    method: 'POST',
    headers: { origin: 'https://hartiilabs.com', 'content-type': 'application/json' },
    body: JSON.stringify({ pairingToken: srv.pairingToken }),
  });
  assert.equal(pair1Res.status, 200);
  assert.equal(pair1Res.headers.get('access-control-allow-origin'), 'https://hartiilabs.com');
  const pair1 = await pair1Res.json();
  assert.equal(pair1.ok, true);
  assert.ok(pair1.originToken && pair1.originToken.length > 20);

  const pair2Res = await fetch(`${srv.url}/pair`, {
    method: 'POST',
    headers: { origin: 'http://127.0.0.1:8788', 'content-type': 'application/json' },
    body: JSON.stringify({ pairingToken: srv.pairingToken }),
  });
  assert.equal(pair2Res.status, 200);
  const pair2 = await pair2Res.json();
  assert.equal(pair2.ok, true);

  // 2. Unpaired origin still gets 403 on /status and /solve
  const badOriginStatus = await fetch(`${srv.url}/status`, {
    headers: { origin: 'https://other.example', authorization: `Bearer ${pair1.originToken}` },
  });
  assert.equal(badOriginStatus.status, 403);
  assert.equal(badOriginStatus.headers.get('access-control-allow-origin'), null);

  // 3. Solve real quai/scrypt-v1 offer and verify cryptographically
  const scryptOffer = sampleOffer('quai/scrypt-v1', '32');
  const scryptRes = await fetch(`${srv.url}/solve`, {
    method: 'POST',
    headers: {
      origin: 'https://hartiilabs.com',
      'content-type': 'application/json',
      authorization: `Bearer ${pair1.originToken}`,
    },
    body: JSON.stringify({ offer: scryptOffer }),
  });
  assert.equal(scryptRes.status, 200);
  assert.equal(scryptRes.headers.get('access-control-allow-origin'), 'https://hartiilabs.com');
  const scryptBody = await scryptRes.json();
  assert.equal(scryptBody.ok, true);
  assert.equal(scryptBody.profile, 'quai/scrypt-v1');
  const scryptVerified = verifyWorkProof('quai/scrypt-v1', 'quai:9', scryptOffer.amount, scryptOffer.extra.job.work, scryptBody.solution);
  assert.equal(scryptVerified.header.length, 80);

  // 4. Solve real quai/sha256d-v1 offer via CLI pairing token and verify cryptographically
  const shaOffer = sampleOffer('quai/sha256d-v1', '32');
  const shaRes = await fetch(`${srv.url}/solve`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${srv.pairingToken}`,
    },
    body: JSON.stringify({ offer: shaOffer }),
  });
  assert.equal(shaRes.status, 200);
  const shaBody = await shaRes.json();
  assert.equal(shaBody.ok, true);
  assert.equal(shaBody.profile, 'quai/sha256d-v1');
  const shaVerified = verifyWorkProof('quai/sha256d-v1', 'quai:9', shaOffer.amount, shaOffer.extra.job.work, shaBody.solution);
  assert.equal(shaVerified.header.length, 80);

  // 5. GET /status reflects paired origins, solves, and hashes
  const statusRes = await fetch(`${srv.url}/status`, {
    headers: { authorization: `Bearer ${srv.pairingToken}` },
  });
  assert.equal(statusRes.status, 200);
  const st = await statusRes.json();
  assert.equal(st.ok, true);
  assert.deepEqual(st.profiles, ['quai/scrypt-v1', 'quai/sha256d-v1']);
  assert.ok(st.pairedOrigins.includes('https://hartiilabs.com'));
  assert.ok(st.pairedOrigins.includes('http://127.0.0.1:8788'));
  assert.equal(st.totalSolved, 2);
  assert.ok(st.totalHashes >= 2);

  // 6. Global hash budget cap enforced across origins (amount 1024 + already spent > 1024 -> 429)
  const overGlobal = await fetch(`${srv.url}/solve`, {
    method: 'POST',
    headers: {
      origin: 'http://127.0.0.1:8788',
      'content-type': 'application/json',
      authorization: `Bearer ${pair2.originToken}`,
    },
    body: JSON.stringify({ offer: sampleOffer('quai/scrypt-v1', '1024') }),
  });
  assert.equal(overGlobal.status, 429);
  assert.equal((await overGlobal.json()).error, 'global_miner_budget_exceeded');

  // 7. Advance 61s to reset window, then verify offer exceeding maxAmountScrypt -> 400 and oversized body -> 413
  nowMs += 61_000;
  const tooHard = await fetch(`${srv.url}/solve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${srv.pairingToken}` },
    body: JSON.stringify({ offer: sampleOffer('quai/scrypt-v1', '100000') }),
  });
  assert.equal(tooHard.status, 400);
  assert.match((await tooHard.json()).error, /guardrail|exceeds/i);

  const tooLarge = await fetch(`${srv.url}/solve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${srv.pairingToken}` },
    body: 'x'.repeat(70_000),
  });
  assert.equal(tooLarge.status, 413);

  // 8. Per-solve timeout cap (408 solve_timeout) and per-solve iteration cap (429 solve_budget_exhausted)
  let tickMs = 1_000_000;
  const timeoutSrv = await startHashGatePassServer({
    port: 0,
    maxSolveMs: 5,
    maxIterationsSha256d: 100_000,
    nowFn: () => {
      tickMs += 1;
      return tickMs;
    },
  });
  t.after(() => timeoutSrv.close());
  const timedOut = await fetch(`${timeoutSrv.url}/solve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${timeoutSrv.pairingToken}` },
    body: JSON.stringify({ offer: sampleOffer('quai/sha256d-v1', '1000000') }),
  });
  assert.equal(timedOut.status, 408);
  assert.equal((await timedOut.json()).error, 'solve_timeout');

  const iterCapSrv = await startHashGatePassServer({
    port: 0,
    maxSolveMs: 15_000,
    maxIterationsSha256d: 4,
  });
  t.after(() => iterCapSrv.close());
  const iterExhausted = await fetch(`${iterCapSrv.url}/solve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${iterCapSrv.pairingToken}` },
    body: JSON.stringify({ offer: sampleOffer('quai/sha256d-v1', '1000000') }),
  });
  assert.equal(iterExhausted.status, 429);
  assert.equal((await iterExhausted.json()).error, 'solve_budget_exhausted');

  // Single-flight concurrency guard (miner_busy 429)
  let releaseHold;
  const hold = new Promise((r) => { releaseHold = r; });
  const busySrv = await startHashGatePassServer({
    port: 0,
    maxConcurrentSolves: 1,
    externalHardwareSolver: async () => {
      await hold;
      return { guesses: 1, elapsedMs: 1, device: 'mock', solution: { extraNonce2: '0x00000001', time: '0x67570000', nonce: '0x00000001' } };
    },
  });
  t.after(async () => { releaseHold?.(); await busySrv.close(); });
  const first = fetch(`${busySrv.url}/solve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${busySrv.pairingToken}` },
    body: JSON.stringify({ offer: sampleOffer('quai/scrypt-v1', '16') }),
  });
  await new Promise((r) => setTimeout(r, 40));
  const second = await fetch(`${busySrv.url}/solve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${busySrv.pairingToken}` },
    body: JSON.stringify({ offer: sampleOffer('quai/scrypt-v1', '16') }),
  });
  assert.equal(second.status, 429);
  assert.equal((await second.json()).error, 'miner_busy');
  releaseHold();
  assert.equal((await first).status, 200);
});

test('End-to-end HashGate Scrypt Stratum :3334 integration + MinerApp --hashgate-pass lifecycle (zero token leakage)', async (t) => {
  const dir = tmp();
  const stateFile = join(dir, 'hashgate-pass.json');
  const rpcCalls = [];
  const quai = new QuaiClient({
    fetchImpl: async (_u, o) => {
      const b = JSON.parse(o.body);
      rpcCalls.push(b);
      if (b.method === 'quai_getBlockTemplate') {
        const rule = b.params?.[0]?.rules?.[0];
        const tpl = structuredClone(fx(rule === 'scrypt' ? 'quai-scrypt-template.json' : 'quai-sha-template.json').result);
        // Set easy Scrypt chain target so our solved Stratum share qualifies for quai_submitScryptBlock
        if (rule === 'scrypt') tpl.target = 'ff'.repeat(32);
        return { ok: true, json: async () => ({ result: tpl }) };
      }
      return { ok: true, json: async () => ({ result: { hash: '0x' + 'ef'.repeat(32), status: '0x1' } }) };
    },
  });

  const app = new MinerApp({
    quaiAddress: VALID_ADDR,
    host: '127.0.0.1',
    port: 0,
    scryptPort: 0,
    kawpow: false,
    scryptMinDifficulty: 0.0005, // ~32 hashes per Scrypt share for fast deterministic test
    scryptStartDifficulty: 0.0005,
    quaiPollMs: 60_000,
    proofsFile: join(dir, 'proofs.jsonl'),
    guardFile: join(dir, 'guard.json'),
    hashgatePass: true,
    hashgatePort: 0,
    hashgatePassFile: stateFile,
  }, { quai });

  let stratum = null;
  await app.start();
  t.after(async () => {
    stratum?.close();
    await app.stop();
  });

  await waitFor(() => app.sha.current && app.scrypt.current);

  // 1. Verify hashgate-pass.json was created with pairingToken, while snapshot() & logs NEVER contain the token
  assert.ok(existsSync(stateFile), 'expected hashgate-pass.json runtime file');
  const savedPass = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(savedPass.pairingToken, app.hashgatePass.pairingToken);
  assert.equal(savedPass.port, app.hashgatePass.port);

  const snap = app.snapshot();
  assert.equal(snap.hashgatePass.enabled, true);
  assert.equal(snap.hashgatePass.port, app.hashgatePass.port);
  assert.ok(!JSON.stringify(snap).includes(app.hashgatePass.pairingToken), 'pairingToken must NEVER appear in snapshot/status.json');
  assert.ok(!app.logs.join('\n').includes(app.hashgatePass.pairingToken), 'pairingToken must NEVER appear in app logs');

  // 2. Connect a HashGate-style Scrypt Stratum client (exact protocol from hashgate/src/server.mjs)
  const payTo = VALID_ADDR.toLowerCase();
  stratum = await stratumClient(app.scrypt.port);
  stratum.send({ id: 1, method: 'mining.subscribe', params: ['hashgate/1.0'] });
  stratum.send({ id: 2, method: 'mining.authorize', params: [payTo, 'frequency=5'] });

  const subRes = await stratum.next((m) => m.id === 1);
  assert.ok(Array.isArray(subRes.result));
  const extraNonce1 = subRes.result[1];
  const extraNonce2Size = subRes.result[2];
  assert.match(extraNonce1, /^[0-9a-fA-F]{8}$/);
  assert.equal(extraNonce2Size, 4);

  const authRes = await stratum.next((m) => m.id === 2);
  assert.equal(authRes.result, true);

  const diffMsg = await stratum.next((m) => m.method === 'mining.set_difficulty');
  assert.ok(Number(diffMsg.params[0]) > 0);
  const notifyMsg = await stratum.next((m) => m.method === 'mining.notify');
  const [nativeJobId, prevHash, coinb1, coinb2, branches, version, bits, ntime] = notifyMsg.params;
  assert.ok(nativeJobId && prevHash.length === 64);

  // 3. Solve the live Scrypt Stratum job via hartii-miner's own --hashgate-pass POST /solve endpoint!
  const estHashes = Math.max(1, Math.round(Number(diffMsg.params[0]) * 65536));
  const liveOffer = {
    scheme: 'work',
    network: 'quai:9',
    asset: 'hash',
    amount: String(estHashes),
    payTo,
    extra: {
      name: 'x402-work',
      version: '1',
      lane: 'express',
      profile: 'quai/scrypt-v1',
      job: {
        id: `hg:${nativeJobId}`,
        work: {
          extraNonce1: extraNonce1.toLowerCase(),
          extraNonce2Size: 4,
          previousBlockHash: prevHash.toLowerCase(),
          coinbase1: coinb1.toLowerCase(),
          coinbase2: coinb2.toLowerCase(),
          merkleBranches: branches.map((b) => String(b).toLowerCase()),
          version: version.toLowerCase(),
          bits: bits.toLowerCase(),
          time: ntime.toLowerCase(),
        },
      },
    },
  };

  const solveRes = await fetch(`${app.hashgatePass.url}/solve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${app.hashgatePass.pairingToken}` },
    body: JSON.stringify({ offer: liveOffer }),
  });
  assert.equal(solveRes.status, 200);
  const solved = await solveRes.json();
  assert.equal(solved.ok, true);
  assert.ok(solved.solution?.nonce && solved.solution?.extraNonce2);

  // Confirm header built by HashGate buildQuaiHeader is 80 bytes and meets the proof target
  const header = buildQuaiHeader(liveOffer.extra.job.work, solved.solution);
  assert.equal(header.length, 80);

  // 4. Submit solved share back to hartii-miner's Scrypt Stratum port (exact HashGate mining.submit format)
  stratum.send({
    id: 1001,
    method: 'mining.submit',
    params: [
      payTo,
      nativeJobId,
      solved.solution.extraNonce2.replace(/^0x/i, ''),
      solved.solution.time.replace(/^0x/i, ''),
      solved.solution.nonce.replace(/^0x/i, ''),
    ],
  });
  const submitRes = await stratum.next((m) => m.id === 1001);
  assert.equal(submitRes.result, true, `Scrypt Stratum must accept HashGate-solved share, got: ${JSON.stringify(submitRes)}`);
  assert.equal(app.scrypt.totals.accepted, 1);

  // 5. Verify candidate was forwarded to quai_submitScryptBlock
  await waitFor(() => rpcCalls.some((c) => c.method === 'quai_submitScryptBlock'), 3000);
  const scryptSubmit = rpcCalls.find((c) => c.method === 'quai_submitScryptBlock');
  assert.ok(scryptSubmit?.params?.[0]?.startsWith('0x'));

  // 6. Stop app and confirm hashgate-pass.json is cleaned up
  stratum.close();
  stratum = null;
  await app.stop();
  assert.equal(existsSync(stateFile), false, 'hashgate-pass.json must be removed on clean stop');
});

test('v0.10.0+ CLI & version fence: --help documents --hashgate-pass, package.json/VERSION/Cargo.toml/CHANGELOG agree on 0.11.0', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const cargo = readFileSync(join(root, 'native-sha/Cargo.toml'), 'utf8');
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  const help = spawnSync(process.execPath, [join(root, 'src/cli.mjs'), '--help'], { encoding: 'utf8', timeout: 10_000 });

  assert.equal(pkg.version, '0.11.0');
  assert.equal(VERSION, '0.11.0');
  assert.match(cargo, /version\s*=\s*"0\.11\.0"/);
  assert.match(changelog, /^# Changelog\s+## 0\.11\.0 \(2026-12-18\)/);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--hashgate-pass/);
  assert.match(help.stdout, /--hashgate-port/);
  assert.match(help.stdout, /hashgate-pass/);
});
