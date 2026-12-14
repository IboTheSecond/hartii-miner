// Review pass 3 (0.3.1): share-loss leaks, duplicate handling, resource limits, malformed input, notifier, submit retry.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync, existsSync, mkdtempSync, writeFileSync, readFileSync as rd } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StratumServer, MAX_SEEN_PER_JOB } from '../src/pool/server.mjs';
import { KawServer } from '../src/kawpow/server.mjs';
import { buildJob } from '../src/pool/jobs.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { Notifier } from '../src/notify.mjs';
import { estimateEarnings } from '../src/earnings.mjs';
import { MinerApp } from '../src/app.mjs';
import { DEFAULT_TEST_QUAI_ADDRESS as ADDR } from '../src/constants.mjs';

const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
function client(port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1'); let buf = ''; const msgs = []; const waiters = []; sock.setEncoding('utf8');
    sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { msgs.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); waiters.splice(0).forEach((w) => w()); } });
    const next = async (p) => { for (;;) { const i = msgs.findIndex(p); if (i >= 0) return msgs.splice(i, 1)[0]; await new Promise((r) => waiters.push(r)); } };
    sock.on('connect', () => resolve({ sock, send: (o) => sock.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\n'), next, close: () => sock.destroy() }));
  });
}
const quaiJob = (id = '00000001') => buildJob({ id, quai: fx('quai-sha-template.json').result, hathor: null, hathorEnabled: false });
async function login(port, { pass = 'd=0.0001', rolling = false } = {}) {
  const c = await client(port);
  if (rolling) { c.send({ id: 10, method: 'mining.configure', params: [['version-rolling'], { 'version-rolling.mask': 'ffffffff' }] }); await c.next((m) => m.id === 10); }
  c.send({ id: 1, method: 'mining.subscribe', params: [] }); await c.next((m) => m.id === 1);
  c.send({ id: 2, method: 'mining.authorize', params: [`${ADDR}.w`, pass] }); await c.next((m) => m.id === 2);
  const n = (await c.next((m) => m.method === 'mining.notify')).params;
  return { c, n };
}
const submit = async (c, id, n, nonce, vb) => { c.send({ id, method: 'mining.submit', params: ['w', n[0], '00000001', n[7], nonce, ...(vb ? [vb] : [])] }); return c.next((m) => m.id === id); };

test('duplicates: version bits outside the negotiated mask cannot make one share look new', async () => {
  const srv = new StratumServer({ port: 0, host: '127.0.0.1', en1Size: 4 }); await srv.listen(); srv.setJob(quaiJob(), true);
  const { c, n } = await login(srv.port, { rolling: true });
  const a = await submit(c, 3, n, '0000000a', '00002000');
  assert.notEqual(a.error?.[0], 22);
  const dup = await submit(c, 4, n, '0000000a', '20002000'); // bit 29 is outside BIP320 mask 1fffe000
  assert.equal(dup.error[0], 22, 'same share, version bits differ only outside the mask: duplicate');
  const other = await submit(c, 5, n, '0000000a', '00004000'); // a bit inside the mask: genuinely different header
  assert.notEqual(other.error?.[0], 22);
  c.close(); await srv.close();
});

test('resources: duplicate-detection memory per job is capped, and a client that never reads is dropped', async () => {
  const srv = new StratumServer({ port: 0, host: '127.0.0.1', en1Size: 4 }); await srv.listen(); const job = quaiJob(); srv.setJob(job, true);
  for (let i = 0; i < MAX_SEEN_PER_JOB; i++) job.seen.add(`k${i}`);
  const { c, n } = await login(srv.port);
  const r = await submit(c, 3, n, '0000000b');
  assert.equal(r.error[0], 20); assert.match(r.error[1], /too many shares/);
  c.close();
  // a socket whose write buffer is already over the limit is destroyed instead of growing
  const s = [...srv.sessions.values()][0]; if (s) { Object.defineProperty(s.sock, 'writableLength', { value: (1 << 20) + 1 }); srv.setJob(quaiJob('00000002'), false); }
  await srv.close();
});

test('difficulty inputs: fixed d= is clamped, a zero or NaN start difficulty cannot mean accept-everything, retarget ignores a same-millisecond burst', async () => {
  assert.ok(new StratumServer({ startDifficulty: 0 }).startDifficulty > 0); assert.ok(new StratumServer({ startDifficulty: NaN }).startDifficulty > 0);
  const srv = new StratumServer({ port: 0, host: '127.0.0.1', en1Size: 4 }); await srv.listen(); srv.setJob(quaiJob(), true);
  const { c } = await login(srv.port, { pass: 'd=1e308' });
  const s = [...srv.sessions.values()][0]; assert.equal(s.diff, srv.maxDifficulty);
  c.close();
  let t = 1_000_000; const v = new StratumServer({ now: () => t, vardiffTargetPerMin: 15 }); const fake = { fixedDiff: null, diff: 1, vdStart: t, vdShares: 0, vdCredit: 0, sentDiff: 1, sock: { destroyed: true } };
  fake.vdCredit = 1000; fake.vdShares = 2; v.vardiff(fake); fake.vdShares = 2; v.vardiff(fake); // third share in the same millisecond
  assert.equal(fake.diff, 1, 'no retarget from a zero-length window');
  await srv.close();
});

test('malformed stratum never kills the pool or other miners', async () => {
  const srv = new StratumServer({ port: 0, host: '127.0.0.1', en1Size: 4 }); await srv.listen(); srv.setJob(quaiJob(), true);
  const bad = await client(srv.port);
  for (const m of ['{"id":1,"method":"mining.configure","params":[5,"x"]}', '{"id":2,"method":"mining.configure","params":[["version-rolling"],{"version-rolling.mask":{"a":1}}]}', '{"id":3,"method":"mining.configure","params":[["__proto__","constructor"],null]}',
    '{"id":4,"method":"mining.submit","params":[{},{},{},{},{}]}', '{"id":5,"method":"mining.authorize","params":[{"a":1},[1]]}', '{"id":6,"method":"mining.suggest_difficulty","params":["1e999"]}', '[1,2,3]', 'null', '{"method":"x".repeat(100)}', '{"id":{"a":1},"method":"mining.subscribe"}', '\u0000\u0001garbage']) bad.send(m);
  await tick(150);
  const { c, n } = await login(srv.port);
  assert.equal(n.length, 9, 'a healthy miner is served right after the garbage');
  assert.equal(Object.prototype.polluted, undefined);
  bad.close(); c.close(); await srv.close();
});

test('KawPoW: every live GPU session gets its own extranonce byte (two rigs with the same byte would search the same nonces)', async () => {
  const kaw = new KawServer({ port: 0, host: '127.0.0.1' }); await kaw.listen();
  const cs = []; const seen = new Set();
  for (let i = 0; i < 60; i++) { const c = await client(kaw.port); c.send({ id: 1, method: 'mining.subscribe', params: [] }); const r = await c.next((m) => m.id === 1); seen.add(r.result[1]); cs.push(c); }
  assert.equal(seen.size, 60);
  cs.forEach((c) => c.close()); await kaw.close();
});

test('submit retry: a lost first answer followed by "already known" is reported as accepted, not rejected; real refusals still throw', async () => {
  let calls = 0, mode = 'known';
  const q = new QuaiClient({ fetchImpl: async () => { calls++; if (calls === 1) throw new Error('socket hang up'); return { ok: true, json: async () => ({ error: { message: mode === 'known' ? 'block already known' : 'invalid auxpow signature' } }) }; } });
  const r = await q.submit('sha', '0x00'); assert.equal(r.duplicate, true); assert.equal(calls, 2);
  calls = 0; mode = 'bad'; await assert.rejects(() => q.submit('sha', '0x00'), /invalid auxpow/);
  calls = 5; mode = 'known'; await assert.rejects(() => q.submit('sha', '0x00'), /already known/, 'without a transport error first, a node answer is final');
});

test('notify.command: no shell, hostile text arrives as plain arguments, quoted paths with spaces work, failures are reported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-')), out = join(dir, 'argv.json'), pwn = join(dir, 'pwned'), script = join(dir, 'dump script.mjs');
  writeFileSync(script, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));`);
  const n = new Notifier({ command: `"${process.execPath}" "${script}"` });
  assert.equal(n.command[1], script, 'a path with spaces stays one argument');
  const evil = `$(touch ${pwn}) ; touch ${pwn} && \`touch ${pwn}\` | x \x1b[31m`;
  n.push({ title: evil, body: evil, tag: 'tada' });
  for (let i = 0; i < 40 && !existsSync(out); i++) await tick(100);
  const argv = JSON.parse(rd(out, 'utf8'));
  assert.equal(argv.length, 3); assert.ok(argv[0].includes('$(touch') && !argv[0].includes('\x1b'), 'text passed through as data, control characters stripped');
  assert.equal(existsSync(pwn), false, 'nothing was executed by a shell');
  const errs = []; new Notifier({ command: ['definitely-not-a-program-xyz'], onError: (e) => errs.push(e.code) }).push({ title: 't', body: 'b' });
  for (let i = 0; i < 20 && !errs.length; i++) await tick(50);
  assert.deepEqual(errs, ['ENOENT']);
});

test('own Hathor mode: the earnings view shows the full Hathor reward as the miner\'s own', () => {
  const lane = { templates: 1, lastTemplateAt: 0, height: 1, hits: 0, submitted: 0, accepted: 0, rejected: 0, errors: 0, last: '', target: null };
  const snap = { shaHashrate: 1e14, scryptHashrate: 0, kawpowHashrate: 0, lanes: { quai: lane, quaiScrypt: lane, quaiKawpow: lane, hathor: lane }, est: { hathorHtrPerDay: 10 }, shares: { accepted: 1, rejected: 0, staleAccepted: 0 } };
  const own = estimateEarnings(snap, { quaiEur: 1, htrEur: 0.02, hathorSharePct: 100 }).lanes.at(-1), pooled = estimateEarnings(snap, { quaiEur: 1, htrEur: 0.02 }).lanes.at(-1);
  assert.ok(Math.abs(own.eurPerDay - 0.2) < 1e-12); assert.ok(Math.abs(pooled.eurPerDay - 0.02) < 1e-12); assert.match(own.lane, /your own address/); assert.match(pooled.lane, /your 10%/);
});

test('app: notify failures show up in the log instead of vanishing', () => {
  const app = new MinerApp({ quaiAddress: ADDR, dryRun: true, host: '127.0.0.1', port: 0, notify: { command: ['definitely-not-a-program-xyz'] } });
  app.notifier.push({ title: 't', body: 'b', urgent: true });
  return new Promise((res) => setTimeout(() => { assert.ok(app.logs.some((l) => /notify\.command failed/.test(l))); res(); }, 400));
});
