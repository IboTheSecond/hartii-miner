// Review pass 2 (0.3.1): Hathor guard end to end, Hathor outages never touch Quai, profit honesty, websocket trigger.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MinerApp } from '../src/app.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { HathorClient } from '../src/hathor/client.mjs';
import { HathorGuard } from '../src/guard.mjs';
import { QuaiWsTrigger } from '../src/quai/ws-trigger.mjs';
import { computeProfitSummary, renderProfitTable } from '../src/profit.mjs';
import { DEFAULT_TEST_QUAI_ADDRESS as ADDR } from '../src/constants.mjs';

const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const base = { quaiAddress: ADDR, allowTestAddress: true, host: '127.0.0.1', port: 0, scryptPort: 0, hathor: true, kawpow: false };

test('guard A/B: with a Scrypt lane running, SHA jobs still alternate commitment / control (job ids are shared between lanes)', async () => {
  let n = 0;
  const tpl = { sha: fx('quai-sha-template.json').result, scrypt: fx('quai-scrypt-template.json').result };
  const quai = new QuaiClient({ fetchImpl: async (u, o) => { const b = JSON.parse(o.body); return { ok: true, json: async () => ({ result: { ...tpl[b.params[0].rules[0]], quairoot: `r${++n}` } }) }; } });
  const hathor = new HathorClient({ fetchImpl: async () => ({ ok: true, json: async () => fx('hathor-template.json') }) });
  const app = new MinerApp({ ...base, scrypt: true, quaiPollMs: 25, hathorPollMs: 60_000, hathorGuard: 'ab' }, { quai, hathor });
  const arms = []; const orig = app.sha.setJob.bind(app.sha);
  app.sha.setJob = (job, clean) => { arms.push(job.hathorActive); return orig(job, clean); };
  await app.start(); await tick(700); await app.stop();
  const on = arms.filter(Boolean).length, off = arms.length - on;
  assert.ok(arms.length >= 8, `enough jobs: ${arms.length}`);
  assert.ok(Math.abs(on - off) <= 1, `commitment jobs ${on} vs control jobs ${off}`);
  assert.ok(arms.every((a, i) => i === 0 || a !== arms[i - 1]), 'strict alternation');
});

test('guard state across restarts: trial counters, proven, suspect and disabled all persist; a corrupt file starts a fresh trial; mode off never re-enables a tripped lane', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hg-')), 'guard.json');
  const a = new HathorGuard({ file, proveAfter: 2 });
  a.record({ commit: true, accepted: true }); a.record({ commit: false, accepted: true });
  const b = new HathorGuard({ file, proveAfter: 2 });
  assert.equal(b.commit.accepted, 1); assert.equal(b.control.accepted, 1); b.record({ commit: true, accepted: true });
  assert.equal(new HathorGuard({ file }).state, 'proven');
  b.record({ commit: true, accepted: false, error: 'failed to extract seal hash' }); // proven + one structure refusal
  assert.notEqual(new HathorGuard({ file }).state, 'proven');
  const t = new HathorGuard({ file }); t.record({ commit: true, accepted: false, error: 'invalid auxpow signature' }); t.record({ commit: true, accepted: false, error: 'invalid auxpow signature' });
  assert.equal(new HathorGuard({ file }).state, 'disabled');
  assert.equal(new HathorGuard({ file, mode: 'off' }).state, 'disabled', 'switching the guard off in config does not undo a trip');
  assert.equal(new HathorGuard({ file }).armForJob(), false);
  writeFileSync(file, '{not json'); assert.equal(new HathorGuard({ file }).state, 'trial');
  writeFileSync(file, JSON.stringify({ state: 'bogus' })); assert.equal(new HathorGuard({ file }).state, 'trial');
});

test('a dead or hanging Hathor node never delays or blocks Quai jobs', async () => {
  let n = 0;
  const quai = new QuaiClient({ fetchImpl: async () => ({ ok: true, json: async () => ({ result: { ...fx('quai-sha-template.json').result, quairoot: `r${++n}` } }) }) });
  const hathor = new HathorClient({ fetchImpl: () => new Promise(() => {}) }); // never answers
  const app = new MinerApp({ ...base, scrypt: false, quaiPollMs: 30, hathorPollMs: 30, hathorGuard: 'ab' }, { quai, hathor });
  const seen = []; const orig = app.sha.setJob.bind(app.sha);
  app.sha.setJob = (job, clean) => { seen.push({ at: Date.now(), root: job.quairoot, active: job.hathorActive, skip: job.hathorSkipReason }); return orig(job, clean); };
  const t0 = Date.now(); await app.start(); await tick(500); await app.stop();
  assert.ok(seen.length >= 5, `Quai kept publishing while Hathor hung: ${seen.length} jobs`);
  assert.ok(seen[0].at - t0 < 200, 'the first Quai job did not wait for Hathor');
  assert.ok(seen.every((j) => j.active === false && j.skip === 'no-template'), 'jobs carry the plain pool tag');
  assert.equal(app.guard.state, 'trial'); assert.equal(app.guard.commit.accepted + app.guard.control.accepted, 0, 'a Hathor outage does not move the guard');
});

test('Hathor outage after a good template: Quai keeps flowing, the stale commitment is dropped after hathorMaxStaleMs', async () => {
  let n = 0, down = false;
  const quai = new QuaiClient({ fetchImpl: async () => ({ ok: true, json: async () => ({ result: { ...fx('quai-sha-template.json').result, quairoot: `r${++n}` } }) }) });
  const hathor = new HathorClient({ fetchImpl: async () => (down ? { ok: false, status: 503, json: async () => ({}) } : { ok: true, json: async () => fx('hathor-template.json') }) });
  const app = new MinerApp({ ...base, scrypt: false, quaiPollMs: 30, hathorPollMs: 30, hathorMaxStaleMs: 150, hathorGuard: 'always' }, { quai, hathor });
  await app.start(); await tick(200);
  assert.equal(app.sha.current.hathorActive, true);
  down = true; await tick(450);
  assert.equal(app.tpl.hathor, null, 'template dropped after the stale limit');
  assert.equal(app.sha.current.hathorActive, false, 'new Quai jobs no longer carry a commitment for a template nobody can refresh');
  assert.ok(app.lanes.quai.templates > 8);
  await app.stop();
});

test('profit table: Hathor shows YOUR share (10% in hartii mode, 100% in own mode), no lock bonus, reward source stated', () => {
  const a = { shaTHs: 100, quaiUsd: 0.005, htrUsd: 0.002, hathorWeight: 69, hathorRewardHtr: 8, shaTarget: '000000000000008e990000000000000000000000000000000000000000000000' };
  const h = computeProfitSummary(a).lanes.hathor, own = computeProfitSummary({ ...a, hathorSharePct: 100 }).lanes.hathor;
  assert.ok(Math.abs(h.htrPerDay - h.foundHtrPerDay / 10) < 1e-5); assert.ok(Math.abs(own.htrPerDay - own.foundHtrPerDay) < 1e-5);
  const t = renderProfitTable(computeProfitSummary(a));
  assert.match(t, /YOUR 10%/); assert.match(t, /assumed default/); assert.ok(!/lock \+|12mo|20\.06/.test(t));
});

test('ws trigger: head events are throttled and a connection that dies at once keeps growing the backoff', () => {
  const made = []; let clock = 0;
  class FakeWS { constructor() { made.push(this); } send() {} close() {} }
  const heads = []; const trig = new QuaiWsTrigger({ url: 'ws://127.0.0.1:1', onHead: (h) => heads.push(h), WebSocketImpl: FakeWS, now: () => clock, onLog: () => {} });
  trig.start(); made[0].onopen();
  const ev = { data: JSON.stringify({ method: 'quai_subscription', params: { result: { number: '0x1' } } }) };
  for (let i = 0; i < 50; i++) { made[0].onmessage(ev); clock += 1; } // 50 events in 50 ms
  assert.equal(heads.length, 1, 'flood collapsed to one poll');
  clock += 200; made[0].onmessage(ev); assert.equal(heads.length, 2);
  const delays = [];
  for (let i = 0; i < 4; i++) { made.at(-1).onopen(); made.at(-1).onclose(); delays.push(trig.lastDelayMs); clearTimeout(trig.timer); trig.start(); }
  assert.ok(delays.every((d, i) => i === 0 || d > delays[i - 1]), `backoff grows while the link never stays up: ${delays}`);
  trig.stop();
});
