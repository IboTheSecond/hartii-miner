import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Upstream } from '../src/lib/upstream.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { StratumServer } from '../src/pool/server.mjs';
import { buildJob } from '../src/pool/jobs.mjs';

const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));

test('upstream: failed endpoint is skipped with backoff, recovers, node refusals are not retried elsewhere', async () => {
  let t = 0; const u = new Upstream(['http://a', 'http://b'], { now: () => t });
  const calls = [];
  assert.equal(await u.run(async (url) => { calls.push(url); if (url === 'http://a') throw new Error('down'); return 'ok'; }), 'ok');
  assert.deepEqual(calls, ['http://a', 'http://b']); assert.equal(u.preferred, 'http://b');
  calls.length = 0; await u.run(async (url) => { calls.push(url); return 1; }); assert.deepEqual(calls, ['http://b']);
  t += 40_000; calls.length = 0; await u.run(async (url) => { calls.push(url); return 1; }); assert.deepEqual(calls, ['http://a'], 'primary endpoint is retried and recovered once its backoff expires');
  await assert.rejects(u.run(async () => { const e = new Error('no'); e.fatal = true; throw e; }), /no/);
});

test('quai client: template falls back to the second RPC, submit goes back to the issuing endpoint', async () => {
  const tpl = fx('quai-sha-template.json').result; const seen = [];
  const f = async (url, o) => { const b = JSON.parse(o.body); seen.push([url, b.method]); if (url === 'http://one') throw new Error('fetch failed'); return { ok: true, json: async () => ({ result: b.method === 'quai_getBlockTemplate' ? structuredClone(tpl) : { hash: '0x1', status: '0x0' } }) }; };
  const q = new QuaiClient({ rpc: ['http://one', 'http://two'], fetchImpl: f });
  const t = await q.getTemplate('sha', '0x00606Ee2fF3A26B20213906a41aa8CAfCB251237');
  assert.equal(t.endpoint, 'http://two');
  await q.submit('sha', '0x00', t.endpoint); assert.deepEqual(seen.at(-1), ['http://two', 'quai_submitShaBlock']);
});

test('quai client: one retry on a transport error, none after the node answered', async () => {
  let n = 0; const q = new QuaiClient({ rpc: 'http://x', fetchImpl: async () => { n++; if (n === 1) throw new Error('fetch failed'); return { ok: true, json: async () => ({ result: { status: '0x1' } }) }; } });
  assert.equal((await q.submit('sha', '0x00')).status, '0x1'); assert.equal(n, 2);
  n = 0; const q2 = new QuaiClient({ rpc: 'http://x', fetchImpl: async () => { n++; return { ok: true, json: async () => ({ error: { message: 'invalid auxpow signature' } }) }; } });
  await assert.rejects(q2.submit('sha', '0x00'), /auxpow/); assert.equal(n, 1);
});

function srvWith(opts = {}) {
  const quai = fx('quai-sha-template.json').result; quai.target = '00000000ffff' + '0'.repeat(52); // hard-ish target
  const job = buildJob({ id: '1', quai, hathor: null, hathorEnabled: false });
  let t = 1_000_000; const s = new StratumServer({ now: () => t, ...opts });
  return { s, job, tick: (ms) => { t += ms; }, quai };
}

test('stale grace: previous job stays submittable for the grace window after a clean job, then expires', () => {
  const { s, job, tick, quai } = srvWith({ staleGraceMs: 3000 });
  s.setJob(job, true);
  const job2 = buildJob({ id: '2', quai, hathor: null, hathorEnabled: false });
  s.setJob(job2, true);
  assert.ok(s.jobs.get('1').expiresAt); assert.equal(s.jobs.get('2').expiresAt, undefined);
  tick(3500); assert.ok(s.now() > s.jobs.get('1').expiresAt);
});

test('vardiff: 0.5 TH/s to 300 TH/s workers converge to ~15 shares/min in a few steps; capped by the chain workshare difficulty', () => {
  const { s, job, tick, quai } = srvWith({ startDifficulty: 1024 });
  quai.target = '0000000000000001' + '0'.repeat(48); // easy chain target => high cap
  s.setJob(buildJob({ id: '9', quai, hathor: null, hathorEnabled: false }), true);
  const sim = (hr) => {
    const w = { sid: 1, worker: 'w', authorized: true, fixedDiff: null, diff: 1024, sentDiff: 1024, vdStart: s.now(), vdShares: 0, vdCredit: 0, lastShare: s.now(), sock: { destroyed: true } };
    let steps = 0;
    for (let i = 0; i < 300; i++) {
      const dt = Math.min(20_000, 1000 * w.diff * 2 ** 32 / hr); tick(dt);
      const before = w.diff; w.vdCredit += w.diff; w.lastShare = s.now(); s.vardiff(w); if (w.diff !== before) steps++;
    }
    return { diff: w.diff, steps };
  };
  for (const th of [0.5, 5, 50, 300]) {
    const r = sim(th * 1e12), ideal = (th * 1e12 / 2 ** 32) * 60 / 15;
    assert.ok(Math.abs(r.diff / ideal - 1) < 0.35, `${th} TH: diff ${r.diff} vs ideal ${ideal}`);
    assert.ok(r.steps <= 8, `${th} TH took ${r.steps} steps`);
  }
  s.setJob(buildJob({ id: '10', quai: { ...quai, target: '00000000ffff' + '0'.repeat(52) }, hathor: null, hathorEnabled: false }), true);
  assert.ok(s.diffCap() < 2, 'cap follows the chain workshare target');
});
