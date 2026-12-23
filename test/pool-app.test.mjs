import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MinerApp } from '../src/app.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { StratumServer } from '../src/pool/server.mjs';
import { buildJob } from '../src/pool/jobs.mjs';
import { PoolAccounting } from '../src/pool/accounting.mjs';
import { readLedger } from '../src/pool/ledger.mjs';
import { stratumClient, login, findShare } from './helpers/stratum.mjs';

const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));
const A = '0x0022646d0cbf8456E6f9f5a5dD6BBB9754ed30f1', B = '0x0004bd2675df7f120FfF0F14a31E203C449B4B81', POOL = '0x0033A4774088d0389D6068d4de12DCB0a7103752';
const tmp = () => mkdtempSync(join(tmpdir(), 'hm-pool-'));
const T243 = (1n << 243n).toString(16).padStart(64, '0'); // template target: hash < 2^243 is a workshare (1 in 8192 hashes)

function mockQuai({ target = T243 } = {}) {
  const sha = fx('quai-sha-template.json').result; sha.target = target;
  const calls = []; let n = 0;
  const quai = new QuaiClient({ fetchImpl: async (u, o) => { const b = JSON.parse(o.body); calls.push(b); return { ok: true, json: async () => ({ result: b.method === 'quai_getBlockTemplate' ? sha : { hash: '0x' + (++n).toString(16).padStart(64, '0'), number: '0x1', status: '0x1' } }) }; } });
  return { quai, calls, sha };
}
const poolApp = (extra = {}, m = mockQuai()) => ({ app: new MinerApp({ mode: 'pool', poolAddress: POOL, host: '127.0.0.1', port: 0, scrypt: false, statusPort: 0, minShareDifficulty: 1e-9, startDifficulty: 1e-6, quaiPollMs: 60000, dataDir: tmp(), ledgerOpts: { syncMs: 0 }, ...extra }, { quai: m.quai }), ...m });
const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const get = (port, path, { method = 'GET', host } = {}) => new Promise((resolve, reject) => { const r = http.request({ port, host: '127.0.0.1', path, method, headers: host ? { host } : {} }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d })); }); r.on('error', reject); r.end(); });

test('pool mode end to end: coinbase = pool address, two miners, PPLNS round recorded when the node accepts a workshare', { timeout: 60000 }, async (t) => {
  const { app, calls } = poolApp();
  // The restart check stops the app on success. A failed assertion must also
  // release its sockets and polling timers so the runner can report the error.
  t.after(async () => { if (!app.stopped) await app.stop(); });
  await app.start(); await settle();
  assert.equal(calls[0].params[0].coinbase, POOL, 'the template is requested for the pool wallet, not for a miner');
  assert.equal(app.snapshot().mode, 'pool');
  const ca = await stratumClient(app.sha.port), cb = await stratumClient(app.sha.port);
  const la = await login(ca, `${A.toLowerCase()}.rig1`, 'd=0.000001'), lb = await login(cb, `${B}.rig1`, 'd=0.000001');
  assert.ok(la.authorized && lb.authorized); assert.equal(la.en1.length, 8, 'Hathor lane is off in pool mode: 4-byte extranonce1'); assert.equal(app.kaw, null, 'KawPoW lane is off in pool mode');
  const job = app.sha.current, T = BigInt('0x' + T243), T244 = 1n << 244n;
  let cursor = { a: 0, b: 1_000_000 };
  const submit = async (c, who, user, lo, hi) => {
    const s = findShare(job, who.en1, lo, hi, { start: cursor[user] }); cursor[user] = s.next + 1;
    const id = 5000 + s.next; c.send({ id, method: 'mining.submit', params: ['w', job.id, s.en2, s.ntimeHex, s.nonceHex] });
    const r = await c.next((m) => m.id === id); assert.equal(r.result, true, JSON.stringify(r)); return s;
  };
  await submit(ca, la, 'a', T, T244); await submit(cb, lb, 'b', T, T244); await submit(cb, lb, 'b', T, T244);
  assert.equal(app.pool.roundCount, 0, 'plain pool shares are not reward events');
  await submit(ca, la, 'a', 0n, T); await settle(250); // a workshare-quality share from A
  assert.equal(calls.filter((c) => c.method === 'quai_submitShaBlock').length, 1, 'exactly the workshare candidate went to the node');
  assert.equal(app.pool.roundCount, 1);
  const { records } = readLedger(app.pool.dir, 'rounds'); const r = records[0];
  const w = 1e-6 * 2 ** 32 / Number((1n << 256n) / (T + 1n));
  assert.equal(r.coinbase, POOL); assert.equal(r.feePercent, 1); assert.equal(r.status, 1); assert.match(r.hash, /^0x0+1$/);
  assert.ok(Math.abs(r.parts[A] / r.total - (2 - 2 * w) / 2) < 1e-9, `A gets the candidate plus the oldest share partially: ${r.parts[A] / r.total}`);
  assert.ok(Math.abs(r.parts[B] / r.total - (2 * w) / 2) < 1e-9);
  assert.equal(Object.keys(r.parts).length, 2);
  assert.equal(readLedger(app.pool.dir, 'shares').records.filter((x) => x.k === 'share').length, 4, 'every accepted share is in the ledger');
  assert.equal(app.proofs.entries.find((e) => e.kind === 'quai-workshare').roundId, r.id);
  // status page: read-only
  const st = await get(app.status.port, '/api/status'); const j = JSON.parse(st.body);
  assert.equal(st.status, 200); assert.equal(j.mode, 'pool'); assert.equal(j.pool.rounds, 1); assert.equal(j.workers.length, 2); assert.equal(j.workers[0].avgTimeFactor, 1, 'shares at the job ntime: no age discount'); assert.ok(j.workers[0].hashrate1m >= 0); assert.equal(j.submissions.length, 1);
  assert.match(st.headers['content-security-policy'], /default-src 'none'/);
  assert.equal((await get(app.status.port, '/')).status, 200); assert.equal((await get(app.status.port, '/app.js')).status, 200);
  assert.equal((await get(app.status.port, '/api/status', { method: 'POST' })).status, 405, 'no write routes');
  assert.equal((await get(app.status.port, '/api/status', { host: 'evil.example' })).status, 403, 'DNS-rebinding guard');
  assert.equal((await get(app.status.port, '/nope')).status, 404);
  ca.close(); cb.close(); const dir = app.pool.dir; await app.stop();
  // restart: nothing accepted is lost, the same workshare hash is not recorded twice
  const again = new PoolAccounting({ dir, windowWorkshares: 2, poolAddress: POOL, ledgerOpts: { syncMs: 0 } });
  assert.equal(again.roundCount, 1); assert.ok(Math.abs(again.split().parts[A] / again.split().total - (2 - 2 * w) / 2) < 1e-6); again.close();
});

test('pool mode refuses usernames that cannot be paid: Qi-ledger, garbage, wrong checksum, missing address', async () => {
  const { app } = poolApp({ statusPort: null });
  await app.start(); await settle();
  for (const bad of ['0x0080' + 'ab'.repeat(18) + '.rig', 'hello.rig', 'rig1', A.slice(0, 10) + 'ZZ' + A.slice(12) + '.x']) {
    const c = await stratumClient(app.sha.port); const l = await login(c, bad);
    assert.equal(l.authorized, false, bad); assert.equal(l.auth.error[0], 24); c.close();
  }
  const ok = await stratumClient(app.sha.port); assert.ok((await login(ok, `${A}.w`)).authorized); ok.close();
  await app.stop();
});

test('pool mode config errors are loud: bad poolAddress, unknown mode; solo stays the default and unchanged', async () => {
  assert.throws(() => new MinerApp({ mode: 'pool', poolAddress: '', dataDir: tmp() }, {}), /poolAddress/);
  assert.throws(() => new MinerApp({ mode: 'pool', poolAddress: '0x0080' + 'ab'.repeat(18), dataDir: tmp() }, {}), /Cyprus-1 Quai address/);
  assert.throws(() => new MinerApp({ mode: 'hybrid', quaiAddress: A }, {}), /mode must be/);
  const m = mockQuai();
  const solo = new MinerApp({ quaiAddress: A, host: '127.0.0.1', port: 0, scrypt: false, hathor: false, dryRun: true, quaiPollMs: 60000 }, { quai: m.quai });
  assert.equal(solo.mode, 'solo'); assert.equal(solo.pool, null); assert.equal(solo.status, null, 'no status page unless asked for in solo mode');
  await solo.start(); await settle(); assert.equal(m.calls[0].params[0].coinbase, A); assert.equal(solo.snapshot().pool, null);
  const c = await stratumClient(solo.sha.port); assert.ok((await login(c, 'whatever.label')).authorized, 'solo: the worker name is only a label'); c.close(); await solo.stop();
});

test('hardening: line cap, per-IP connection limit, ban after repeated invalid shares', { timeout: 30000 }, async () => {
  const { app } = poolApp({ statusPort: null, limits: { maxPerIp: 3 }, banInvalidShares: 4 });
  await app.start(); await settle();
  // oversized line without a newline
  const big = await stratumClient(app.sha.port); big.raw('x'.repeat(9000)); await settle(200); assert.equal(big.isClosed(), true, 'line over 8 KiB without newline: connection dropped');
  // per-IP limit (3 open at once)
  const cs = []; for (let i = 0; i < 3; i++) cs.push(await stratumClient(app.sha.port));
  const fourth = await stratumClient(app.sha.port); await settle(200); assert.equal(fourth.isClosed(), true, 'fourth connection from one IP refused');
  assert.equal(cs[0].isClosed(), false);
  cs[1].close(); cs[2].close();
  // ban: 4 invalid (low difficulty) shares
  const l = await login(cs[0], `${A}.w`, 'd=1000000'); const job = app.sha.current;
  for (let i = 0; i < 4; i++) cs[0].send({ id: 900 + i, method: 'mining.submit', params: ['w', job.id, '0000000' + i, job.ntime.toString(16).padStart(8, '0'), '0000000' + i] });
  await settle(300);
  assert.equal(cs[0].isClosed(), true, 'banned worker disconnected'); assert.ok(app.sha.isBanned('127.0.0.1'));
  const again = await stratumClient(app.sha.port); await settle(200); assert.equal(again.isClosed(), true, 'a banned IP cannot reconnect');
  await app.stop();
});

test('stale policy: a job stays submittable for the grace period but never more than maxHeightLag Quai heights behind', async () => {
  const sha = fx('quai-sha-template.json').result;
  const srv = new StratumServer({ host: '127.0.0.1', port: 0, staleGraceMs: 600000, maxHeightLag: 2, en1Size: 4, startDifficulty: 1e9 });
  await srv.listen();
  const jobs = [0, 1, 2, 3].map((i) => buildJob({ id: `0000000${i}`, quai: { ...sha, quaiheight: 1000 + i, target: 'ff'.repeat(32) }, hathor: null, hathorEnabled: false }));
  for (const j of jobs) srv.setJob(j, true);
  const c = await stratumClient(srv.port); await login(c, `${A}.w`);
  const code = async (job) => { const id = 7000 + Number(job.id); c.send({ id, method: 'mining.submit', params: ['w', job.id, '00000000', job.ntime.toString(16).padStart(8, '0'), '00000001'] }); const r = await c.next((m) => m.id === id); return r.error?.[0] ?? 'ok'; };
  assert.equal(await code(jobs[0]), 21, 'height 1000 vs newest 1003: 3 behind, refused');
  assert.notEqual(await code(jobs[1]), 21, 'height 1001: 2 behind, still submittable');
  assert.notEqual(await code(jobs[2]), 21); assert.notEqual(await code(jobs[3]), 21);
  c.close(); await srv.close();
});

test('job policy "height": seal-hash-only changes never reach the ASIC, a new signature time is a non-clean job, a new Quai block is a clean job', async () => {
  const sha = fx('quai-sha-template.json').result; const cur = { ...sha };
  const quai = new QuaiClient({ fetchImpl: async () => ({ ok: true, json: async () => ({ result: { ...cur } }) }) });
  const app = new MinerApp({ quaiAddress: A, host: '127.0.0.1', port: 0, scrypt: false, hathor: false, dryRun: true, quaiPollMs: 25, minJobIntervalMs: 120, cleanJobsOn: 'height' }, { quai });
  const pubs = []; const orig = app.sha.setJob.bind(app.sha); app.sha.setJob = (job, clean) => { pubs.push({ clean, root: job.quairoot, height: job.quaiHeight, ntime: job.ntime }); return orig(job, clean); };
  await app.start(); await settle(100);
  assert.equal(pubs.length, 1); assert.equal(pubs[0].clean, true, 'first job');
  for (let i = 0; i < 5; i++) { cur.quairoot = `seal-${i}`; cur.coinb1 = sha.coinb1; await settle(60); }
  assert.equal(pubs.length, 1, 'five seal-hash changes inside one Quai block: no new job, no flush');
  cur.curtime = sha.curtime + 3; cur.quairoot = 'seal-new-sig'; await settle(200);
  assert.equal(pubs.length, 2); assert.equal(pubs[1].clean, false, 'a new signature time refreshes the job without a flush');
  cur.quaiheight = sha.quaiheight + 1; cur.quairoot = 'seal-new-block'; await settle(100);
  assert.equal(pubs.length, 3); assert.equal(pubs[2].clean, true, 'a new Quai block flushes');
  await app.stop();
  assert.throws(() => new MinerApp({ quaiAddress: A, cleanJobsOn: 'whenever' }, {}), /cleanJobsOn/);
});
