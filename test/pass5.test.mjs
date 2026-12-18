import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { estimateEarnings, PriceFeed, targetToHashes } from '../src/earnings.mjs';
import { runDoctor, renderDoctor } from '../src/doctor.mjs';
import { renderTable } from '../src/ui.mjs';
import { DEFAULTS } from '../src/constants.mjs';

const ADDR = '0x00606Ee2fF3A26B20213906a41aa8CAfCB251237';
const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8')).result;
const lane = (o = {}) => ({ templates: 1, lastTemplateAt: 0, height: 1, hits: 0, submitted: 0, accepted: 0, rejected: 0, errors: 0, last: '', target: null, ...o });

test('earnings: hits/day = hashrate*86400/hashes-per-hit, QUAI = hits*reward, EUR from the price; Hathor share is 10% of the HTR value', () => {
  const target = '0000000000000000ffff000000000000000000000000000000000000000000000'.slice(0, 64);
  const hashes = targetToHashes(target);
  const snap = { shaHashrate: 1e14, scryptHashrate: 0, kawpowHashrate: 0, lanes: { quai: lane({ target }), quaiScrypt: lane(), quaiKawpow: lane(), hathor: lane() },
    est: { hathorHtrPerDay: 10 }, shares: { accepted: 90, rejected: 10, staleAccepted: 9 } };
  const e = estimateEarnings(snap, { quaiEur: 0.5, htrEur: 0.02, workshareReward: 2 });
  const sha = e.lanes[0]; const hits = 1e14 * 86400 / hashes;
  assert.ok(Math.abs(sha.hitsPerDay - hits) / hits < 1e-9); assert.ok(Math.abs(sha.quaiPerDay - hits * 2) < 1e-6); assert.ok(Math.abs(sha.eurPerDay - hits) < 1e-6);
  const h = e.lanes.at(-1); assert.ok(Math.abs(h.eurPerDay - 10 * 0.02 * 0.1) < 1e-12); assert.ok(Math.abs(h.quaiPerDay - h.eurPerDay / 0.5) < 1e-12);
  assert.equal(e.rejectPct, 10); assert.equal(e.staleAcceptedPct, 10);
  const none = estimateEarnings(snap, {}); assert.equal(none.lanes[0].quaiPerDay, null, 'no reward known: no number is invented');
  const table = renderTable({ at: 1, uptimeSec: 1, quaiAddress: ADDR, ports: { sha: 3333, scrypt: null, kawpow: 3335 }, workers: [], shaHashrate: 1e14, scryptHashrate: 0, kawpowHashrate: 0, shares: snap.shares, lanes: snap.lanes, hathorJob: null, est: { hathorBlocksPerDay: null, quaiTargetHitsPerDay: null }, earnings: e, logs: [] });
  assert.match(table, /Estimated earnings per day/); assert.match(table, /10\.00% shares rejected/);
});

test('price feed: read-only GET, cached, failure leaves the old value', async () => {
  let calls = 0, fail = false, t = 0;
  const feed = new PriceFeed({ now: () => t, ttlMs: 1000, fetchImpl: async (url, o) => { calls++; assert.equal(o.method, undefined); assert.ok(!o.body); if (fail) throw new Error('down'); return { ok: true, json: async () => ({ 'quai-network': { eur: 0.07, usd: 0.08 }, hathor: { eur: 0.02 } }) }; } });
  await feed.refresh(); assert.equal(feed.peek().quaiEur, 0.07); assert.equal(calls, 1);
  fail = true; t = 5000; feed.peek(); await new Promise((r) => setTimeout(r, 20)); assert.equal(feed.cache.quaiEur, 0.07);
});

test('doctor: reports a bad address with the fix, an old Node, a dead template as FAIL; a healthy setup passes', async () => {
  const tpl = fx('quai-sha-template.json');
  const good = { getTemplate: async () => Object.defineProperty({ ...tpl, curtime: Math.floor(Date.now() / 1000) }, 'endpoint', { value: 'http://node' }) };
  const hathor = { getTemplate: async () => ({ endpoint: 'http://h', height: 5, parents: [1, 2, 3] }) };
  const cfg = { ...DEFAULTS, host: '127.0.0.1', quaiAddress: ADDR, allowTestAddress: true, hathor: true, hathorAddress: 'HG4Frrn5xoZw93d3ZRoB6rfKnaqJoEiKz1', scrypt: false, kawpow: false };
  const ok = await runDoctor(cfg, { quai: good, hathor, portProbe: async () => null });
  assert.equal(ok.ok, true, renderDoctor(ok)); assert.ok(ok.checks.some((c) => c.name === 'Quai SHA-256 template' && c.status === 'ok'));
  const bad = await runDoctor({ ...cfg, quaiAddress: ADDR.toLowerCase() }, { quai: good, hathor, portProbe: async () => null });
  assert.equal(bad.ok, false); assert.match(renderDoctor(bad), /Use 0x00606Ee2fF3A26B20213906a41aa8CAfCB251237/);
  const old = await runDoctor(cfg, { quai: good, hathor, nodeVersion: '18.0.0', portProbe: async () => null }); assert.equal(old.ok, false);
  const dead = await runDoctor(cfg, { quai: { getTemplate: async () => { throw new Error('connect refused'); } }, hathor: { getTemplate: async () => { throw new Error('502'); } }, portProbe: async () => 'EADDRINUSE' });
  assert.equal(dead.ok, false); assert.ok(dead.checks.find((c) => c.name.startsWith('Hathor node')).status === 'warn', 'Hathor down only warns: Quai mining is unaffected');
  assert.ok(dead.checks.find((c) => c.name.startsWith('Port 3333')).status === 'warn');
  const lan = await runDoctor({ ...cfg, host: '0.0.0.0' }, { quai: good, hathor, portProbe: async () => null }); assert.match(renderDoctor(lan), /--allow/);
});
