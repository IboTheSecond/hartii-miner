import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsonlLedger, readLedger } from '../src/pool/ledger.mjs';
import { Upstream } from '../src/lib/upstream.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { HathorClient } from '../src/hathor/client.mjs';
import { MinerApp } from '../src/app.mjs';
import { StatusServer } from '../src/status-server.mjs';
import { ConnPolicy } from '../src/security.mjs';
import { formatProofLine } from '../src/proofs.mjs';
import { renderPool, renderTable } from '../src/ui.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { VERSION } from '../src/constants.mjs';
import { stratumClient, login } from './helpers/stratum.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(root, 'src/cli.mjs');
const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));
const tmp = () => mkdtempSync(join(tmpdir(), 'hm-v090-r-'));
const VALID_ADDR = '0x0047AA92E8eC858e848d3fC789DDA376536f2d29';

function runCli(args, home) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, HARTII_MINER_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`runCli timeout: ${args.join(' ')}`)); }, 20_000);
    timer.unref();
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

test('status.json tick resilience: failed status.json write (EISDIR/EBUSY) is caught and never crashes the miner', async () => {
  const home = tmp();
  // Pre-create status.json as a DIRECTORY so writeFileSync/renameSync throws EISDIR on every 2s tick
  mkdirSync(join(home, 'status.json'), { recursive: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    quaiAddress: VALID_ADDR,
    quaiRpc: 'http://127.0.0.1:1',
    dryRun: true,
    scrypt: false,
    kawpow: false,
    hathor: false,
  }));

  const child = spawn(process.execPath, [CLI, 'start', '--host', '127.0.0.1', '--port', '0', '--plain', '--dry-run'], {
    env: { ...process.env, HARTII_MINER_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d.toString('utf8'); });
  child.stderr.on('data', (d) => { err += d.toString('utf8'); });

  try {
    // Wait 2600ms so both the initial tick() and the 2000ms setInterval(tick) fire
    await new Promise((r) => setTimeout(r, 2600));
    assert.equal(child.exitCode, null, `miner crashed on status.json write error! exit=${child.exitCode} stderr=${err} stdout=${out}`);
  } finally {
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.kill();
    await new Promise((r) => { child.once('exit', r); setTimeout(r, 1500).unref(); });
  }
});

test('ledger rotation resilience: transient rename failure resets/reopens fd with zero EBADF and zero lost records', () => {
  const dir = tmp();
  let t = 1_000_000;
  const ledger = new JsonlLedger(dir, 'shares', { maxBytes: 180, syncMs: 0, now: () => t });
  const errors = [];
  for (let i = 0; i < 20; i++) {
    t += 1000;
    // On i === 2 (first rotation trigger), point target dir at an invalid path for ONE call so real renameSync throws, then restore dir
    const savedDir = ledger.dir;
    if (i === 2) ledger.dir = join(dir, 'transient-lock-missing-dir');
    try {
      ledger.append({ k: 'share', seq: i, payload: 'x'.repeat(40) });
    } catch (e) {
      errors.push(e.code || e.message);
    } finally {
      ledger.dir = savedDir;
    }
  }
  ledger.close();

  assert.ok(!errors.includes('EBADF'), `failed rotation left closed fd causing permanent EBADF: ${JSON.stringify(errors)}`);
  assert.equal(errors.length, 0, `expected transient rotation failure to recover and still append record, got errors=${JSON.stringify(errors)}`);
  const { records, skipped } = readLedger(dir, 'shares');
  assert.equal(skipped, 0);
  assert.deepEqual(records.map((r) => r.seq), [...Array(20).keys()], 'all 20 records must be preserved with zero EBADF');
});

test('ws newHeads during in-flight poll: queues immediate follow-up for SHA, Scrypt, and KawPoW', async () => {
  const shaBase = fx('quai-sha-template.json').result;
  const kawBase = fx('quai-kawpow-template.json').result;
  let chainHeight = 200;
  const quai = new QuaiClient({
    fetchImpl: async (_u, o) => {
      const b = JSON.parse(o.body);
      const rule = b.params?.[0]?.rules?.[0];
      const hSnap = chainHeight;
      await new Promise((r) => setTimeout(r, 120));
      const tpl = structuredClone(rule === 'kawpow' ? kawBase : shaBase);
      tpl.height = hSnap;
      tpl.quaiheight = hSnap;
      tpl.quairoot = `${hSnap}`.padStart(64, 'c');
      tpl.previousblockhash = `${hSnap}`.padStart(64, 'd');
      return { ok: true, json: async () => ({ result: tpl }) };
    },
  });

  let wsInstance = null;
  class FakeWs {
    constructor(url) {
      this.url = url;
      wsInstance = this;
      setTimeout(() => this.onopen?.(), 5);
    }
    send() {}
    close() {}
  }
  const prevWs = globalThis.WebSocket;
  globalThis.WebSocket = FakeWs;

  const d = tmp();
  const app = new MinerApp({
    quaiAddress: VALID_ADDR,
    dryRun: true,
    host: '127.0.0.1',
    port: 0,
    scrypt: false,
    kawpow: true,
    quaiPollMs: 300,
    quaiWs: 'ws://127.0.0.1:8546',
    proofsFile: join(d, 'proofs.jsonl'),
    guardFile: join(d, 'guard.json'),
  }, { quai, prices: { peek: () => ({}) } });

  let gpuSock = null;
  try {
    await app.start();
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(app.sha.current?.height, 200);

    // Connect GPU (starts 120ms KawPoW poll at height 200); wait until the 300ms interval starts an in-flight SHA + KawPoW poll (at ~300ms -> 330ms is 30ms into the 120ms poll!)
    gpuSock = await stratumClient(app.kaw.port);
    await login(gpuSock, `${VALID_ADDR}.gpu1`, 'x');
    await new Promise((r) => setTimeout(r, 150)); // t ~ 330ms: second 300ms poll is currently 30ms in-flight with hSnap=200!

    // Now pause future interval timers by advancing chainHeight=201 and firing WS newHeads MID-POLL!
    app.timers.forEach(clearInterval);
    chainHeight = 201;
    wsInstance.onmessage({ data: JSON.stringify({ method: 'quai_subscription', params: { result: { number: '0xc9' } } }) });

    // Wait 320ms for the in-flight poll (remaining ~90ms) + queued follow-up poll (120ms) to finish
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(app.sha.current?.height, 201, 'SHA lane must run queued follow-up poll after in-flight poll finishes');
    assert.equal(app.kaw.current?.height, 201, 'KawPoW lane must also be triggered and coalesced on WS newHeads');
  } finally {
    gpuSock?.close();
    await app.stop();
    globalThis.WebSocket = prevWs;
  }
});

test('upstream JSON-RPC error failover & primary recovery: read RPC errors fail over to secondary, and primary is recovered after backoff', async () => {
  const shaTpl = fx('quai-sha-template.json').result;
  let now = 1000;
  let primaryHealthy = false;
  const hitCounts = { primary: 0, fallback: 0 };

  const quai = new QuaiClient({
    rpc: ['http://127.0.0.1:9200', 'https://rpc.quai.network/cyprus1'],
    fetchImpl: async (url, o) => {
      const b = JSON.parse(o.body);
      if (url === 'http://127.0.0.1:9200') {
        hitCounts.primary++;
        if (!primaryHealthy) {
          return { ok: true, json: async () => ({ error: { code: -32000, message: 'no AuxPow in pending header' } }) };
        }
        return { ok: true, json: async () => ({ result: { ...structuredClone(shaTpl), height: 9001 } }) };
      }
      hitCounts.fallback++;
      if (b.method === 'quai_submitShaBlock') {
        return { ok: true, json: async () => ({ error: { code: -32000, message: 'invalid auxpow signature' } }) };
      }
      return { ok: true, json: async () => ({ result: { ...structuredClone(shaTpl), height: 9000 } }) };
    },
  });
  quai.up.now = () => now;

  // 1. Primary returns JSON-RPC error -> getTemplate MUST fail over to fallback instead of throwing fatal!
  const t1 = await quai.getTemplate('sha', VALID_ADDR);
  assert.equal(t1.endpoint, 'https://rpc.quai.network/cyprus1');
  assert.equal(t1.height, 9000);
  assert.ok(quai.up.state.get('http://127.0.0.1:9200').fails >= 1, 'JSON-RPC error on read must mark primary failed, not ok');

  // 2. While primary is in backoff, reads go straight to fallback without hammering primary
  const beforePrimary = hitCounts.primary;
  const t2 = await quai.getTemplate('sha', VALID_ADDR);
  assert.equal(t2.endpoint, 'https://rpc.quai.network/cyprus1');
  assert.equal(hitCounts.primary, beforePrimary, 'primary in backoff is skipped');

  // 3. Once backoff expires and primary recovers, Upstream automatically fails back to primary (list[0])!
  now += 60_000;
  primaryHealthy = true;
  const t3 = await quai.getTemplate('sha', VALID_ADDR);
  assert.equal(t3.endpoint, 'http://127.0.0.1:9200', 'primary endpoint must recover once backoff expires');
  assert.equal(t3.height, 9001);

  // 4. Submit refusals from a node are still final (never retried)
  const fallbackBefore = hitCounts.fallback;
  await assert.rejects(() => quai.submit('sha', '0x00', 'https://rpc.quai.network/cyprus1'), /invalid auxpow signature/);
  assert.equal(hitCounts.fallback, fallbackBefore + 1, 'node submit refusal must not retry');
});

test('StatusServer /health surfaces Quai template staleness (503 when stale or dead RPC, 200 when fresh)', async () => {
  let snap = {
    at: 100_000,
    uptimeSec: 10,
    ports: { sha: 3333, scrypt: null, kawpow: null },
    shares: { accepted: 0, rejected: 0, staleAccepted: 0 },
    lanes: {
      quai: { templates: 5, lastTemplateAt: 95_000, errors: 0 },
      quaiScrypt: { templates: 0, lastTemplateAt: 0, errors: 0 },
      quaiKawpow: { templates: 0, lastTemplateAt: 0, errors: 0 },
    },
  };
  const srv = new StatusServer({ host: '127.0.0.1', port: 0, maxTemplateAgeMs: 30_000, getSnapshot: () => snap, version: '0.9.0' });
  const port = await srv.listen();
  try {
    // Fresh (5s old <= 30s) -> 200 ok
    const rOk = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(rOk.status, 200);
    assert.equal((await rOk.text()).trim(), 'ok');

    // Stale (45s old > 30s) -> 503 stale
    snap = { ...snap, at: 140_000 };
    const rStale = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(rStale.status, 503);
    assert.match(await rStale.text(), /stale/i);

    // /health/live remains 200 for plain process liveness
    const rLive = await fetch(`http://127.0.0.1:${port}/health/live`);
    assert.equal(rLive.status, 200);

    // /metrics exposes template age gauge
    const metrics = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
    assert.match(metrics, /hartii_miner_template_age_seconds\{lane="sha256"\} 45/);

    // Dead RPC from startup (0 templates, errors > 0) -> 503
    snap = { ...snap, at: 105_000, lanes: { ...snap.lanes, quai: { templates: 0, lastTemplateAt: 0, errors: 2 } } };
    const rDead = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(rDead.status, 503);
  } finally {
    await srv.close();
  }
});

test('terminal escape & hostile hash sanitization: strips ESC/BEL from worker addresses, proofs, pool-status, and rejects non-hex node hashes', async () => {
  const escPayload = '\x1b]52;c;PWNED\x07\x1b[2J';
  const sha = fx('quai-sha-template.json').result;
  sha.target = 'ff'.repeat(32);

  const quai = new QuaiClient({
    fetchImpl: async (_u, o) => {
      const b = JSON.parse(o.body);
      if (b.method === 'quai_getBlockTemplate') return { ok: true, json: async () => ({ result: sha }) };
      // Hostile node returning terminal escapes + command characters in hash
      return { ok: true, json: async () => ({ result: { hash: `0x${escPayload}"&calc&"`, status: 1 } }) };
    },
  });

  const d = tmp();
  const app = new MinerApp({
    quaiAddress: VALID_ADDR,
    host: '127.0.0.1',
    port: 0,
    scrypt: false,
    kawpow: false,
    startDifficulty: 1e-6,
    quaiPollMs: 60_000,
    proofsFile: join(d, 'proofs.jsonl'),
    guardFile: join(d, 'guard.json'),
  }, { quai, prices: { peek: () => ({}) } });

  let c = null;
  await app.start();
  try {
    const t0 = Date.now();
    while (!app.sha.current && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20));
    c = await stratumClient(app.sha.port);
    await login(c, `${escPayload}.rig\x1b[31m`, 'd=1000000,lock=1');
    const notify = (await c.next((m) => m.method === 'mining.notify')).params;
    c.send({ id: 9, method: 'mining.submit', params: ['rig', notify[0], '01020304', notify[7], '00000007'] });
    await c.next((m) => m.id === 9);
    const t1 = Date.now();
    while (!app.proofs.entries.length && Date.now() - t1 < 5000) await new Promise((r) => setTimeout(r, 20));

    const snap = app.snapshot();
    assert.ok(!/[\x1b\x07]/.test(snap.workers[0].address), `worker address leaked raw control chars: ${JSON.stringify(snap.workers[0].address)}`);
    assert.ok(!/[\x1b\x07]/.test(snap.workers[0].worker));
    assert.equal(app.proofs.entries.at(-1)?.hash, null, 'non-hex hostile hash from node must be sanitized to null');

    const proofOut = formatProofLine({ lane: `sha${escPayload}`, outcome: 'accepted', hash: `0x123${escPayload}`, status: 1, statusName: `valid${escPayload}`, links: [`https://quaiscan.io/block/${escPayload}`] });
    assert.ok(!/[\x1b\x07]/.test(proofOut), 'formatProofLine must strip all control bytes');

    const poolOut = renderPool({
      ...snap,
      version: `0.9.0${escPayload}`,
      quaiAddress: `${VALID_ADDR}${escPayload}`,
      pool: {
        feePercent: 1,
        windowWorkshares: 2,
        windowShares: 1,
        rounds: 1,
        window: [{ address: `addr${escPayload}`, pct: 100 }],
        recentRounds: [{ t: Date.now(), lane: `sha${escPayload}`, status: 1, height: 1, hash: `0x${escPayload}` }],
      },
    });
    assert.ok(!/[\x1b\x07]/.test(poolOut), 'renderPool must strip all control bytes');
    assert.ok(!/[\x1b\x07]/.test(renderTable(snap)), 'renderTable must strip all control bytes');
  } finally {
    c?.close();
    await app.stop();
  }
});

test('CLI UX & guards: --flag=value, start --help, unknown flags, NaN numeric guards, ConnPolicy NaN defense, friendly EADDRINUSE, doctor allowlist check', async () => {
  // 1. ConnPolicy defense-in-depth against NaN numeric limits
  const pol = new ConnPolicy({ maxConnections: NaN, maxPerIp: NaN, maxMsgPerSec: NaN });
  assert.equal(pol.maxConnections, 2000);
  assert.equal(pol.maxPerIp, 64);
  assert.equal(pol.maxMsgPerSec, 200);

  // 2. --flag=value works in init without eating adjacent flags
  const home = tmp();
  const initRes = await runCli(['init', `--quai=${VALID_ADDR.toLowerCase()}`, '--allow=192.168.10.0/24'], home);
  assert.equal(initRes.status, 0, initRes.stderr + initRes.stdout);
  const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  assert.equal(cfg.quaiAddress, VALID_ADDR);
  assert.deepEqual(cfg.allow, ['192.168.10.0/24']);

  // 3, 4 & 5. Run help, unknown flags, NaN numeric guards, and friendly EADDRINUSE subprocesses in bounded waves of 3
  const blocker = net.createServer();
  const heldPort = await new Promise((res) => blocker.listen(0, '127.0.0.1', () => res(blocker.address().port)));
  try {
    const helpCases = [['start', '--help'], ['init', '--help'], ['help'], ['--help']];
    const badNumCases = [['start', '--max-conns=abc'], ['start', '--port', 'notanumber'], ['start', '--goal=NaN'], ['start', '--status-port=99999'], ['start', '--epoch-blocks=0'], ['start', '--cpu-threads=-2']];
    const allCases = [
      ...helpCases,
      ['start', '--not-a-real-flag'],
      ...badNumCases,
      ['start', '--host=127.0.0.1', `--port=${heldPort}`, '--no-scrypt', '--no-kawpow'],
    ];
    const allResults = [];
    for (let i = 0; i < allCases.length; i += 3) {
      const wave = await Promise.all(allCases.slice(i, i + 3).map((a) => runCli(a, home)));
      allResults.push(...wave);
    }
    const helpResults = allResults.slice(0, helpCases.length);
    const unk = allResults[helpCases.length];
    const badNumResults = allResults.slice(helpCases.length + 1, helpCases.length + 1 + badNumCases.length);
    const busyRes = allResults[allResults.length - 1];

    for (let i = 0; i < helpCases.length; i++) {
      const hr = helpResults[i];
      assert.equal(hr.status, 0, `expected exit 0 for ${helpCases[i].join(' ')}, got ${hr.status}: ${hr.stderr}`);
      assert.match(hr.stdout, /hartii-miner <command>/);
    }

    assert.equal(unk.status, 2);
    assert.match(unk.stderr, /unknown option/i);

    for (let i = 0; i < badNumCases.length; i++) {
      const nr = badNumResults[i];
      assert.equal(nr.status, 2, `expected exit 2 for ${badNumCases[i].join(' ')}, got ${nr.status}`);
    }

    assert.equal(busyRes.status, 2, `expected exit 2 on EADDRINUSE, got ${busyRes.status}: ${busyRes.stderr}`);
    assert.match(busyRes.stderr, /in use|already running/i);
    assert.ok(!busyRes.stderr.includes('setupListenHandle'), `must not dump raw Node stack trace: ${busyRes.stderr}`);
  } finally {
    await new Promise((r) => blocker.close(r));
  }

  // 6. doctor catches a malformed allowlist CIDR as FAIL instead of passing
  const shaTpl = fx('quai-sha-template.json').result;
  const docBadAllow = await runDoctor(
    { quaiAddress: VALID_ADDR, host: '0.0.0.0', port: 0, scrypt: false, kawpow: false, hathor: false, allow: ['192.168.1.bad'] },
    {
      quai: { getTemplate: async () => Object.defineProperty({ ...shaTpl, curtime: Math.floor(Date.now() / 1000) }, 'endpoint', { value: 'http://127.0.0.1' }) },
      hathor: new HathorClient({ fetchImpl: async () => { throw new Error('unused'); } }),
      portProbe: async () => null,
    },
  );
  assert.equal(docBadAllow.ok, false);
  assert.equal(docBadAllow.checks.find((c) => /allowlist/i.test(c.name))?.status, 'fail');
});

test('v0.9.0+ version & docs fence: package.json, VERSION, CHANGELOG head, Windows GNU native-sha docs, and clean miner.mjs defaults agree', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const quickstart = readFileSync(join(root, 'QUICKSTART.md'), 'utf8');
  const minerSrc = readFileSync(join(root, 'src/miner.mjs'), 'utf8');

  assert.equal(pkg.version, VERSION);
  assert.match(changelog, new RegExp(`^# Changelog\\s+## ${pkg.version.replaceAll('.', '\\.')} \\(`));
  assert.match(changelog, /## 0\.9\.0 \(2026-12-18\)/);
  assert.match(readme, /stable-x86_64-pc-windows-gnu/);
  assert.match(quickstart, /stable-x86_64-pc-windows-gnu/);
  assert.match(quickstart, /status valid/);
  assert.ok(!minerSrc.includes('stratumx'), 'src/miner.mjs must not default to a third-party pool host');
});

