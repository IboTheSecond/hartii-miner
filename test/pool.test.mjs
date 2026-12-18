import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MinerApp } from '../src/app.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { HathorClient, quaiTag, parseTag } from '../src/hathor/client.mjs';
import { parseUser, parsePassword, StratumServer } from '../src/pool/server.mjs';
import { selftest, fixtureClients } from '../src/selftest.mjs';
import { verifyBlock } from './helpers/hathor-parser.mjs';
import { computePayouts, listBlocks, toCsv } from '../scripts/hathor-payouts.mjs';

const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));
const ADDR = '0x00606Ee2fF3A26B20213906a41aa8CAfCB251237';
const MINER = fileURLToPath(new URL('../src/miner.mjs', import.meta.url));

test('stratum framing: parseUser and parsePassword', () => {
  assert.deepEqual(parseUser('0xabc.rig1'), { address: '0xabc', worker: 'rig1' });
  assert.deepEqual(parseUser('0xabc'), { address: '0xabc', worker: 'default' });
  assert.equal(parsePassword('d=0.5'), 0.5); assert.equal(parsePassword('x'), null); assert.equal(parsePassword('c=BTC,d=16'), 16);
});

function rpcClient(conn, port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1'); let buf = ''; const msgs = []; const waiters = [];
    sock.setEncoding('utf8');
    sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); msgs.push(m); waiters.splice(0).forEach((w) => w()); } });
    const next = async (pred) => { for (;;) { const i = msgs.findIndex(pred); if (i >= 0) return msgs.splice(i, 1)[0]; await new Promise((r) => waiters.push(r)); } };
    sock.on('connect', () => resolve({ send: (o) => sock.write(JSON.stringify(o) + '\n'), next, close: () => sock.destroy() }));
  });
}

test('stratum framing end to end: subscribe, authorize, set_difficulty, notify, submit errors', async () => {
  const app = new MinerApp({ quaiAddress: ADDR, allowTestAddress: true, host: '127.0.0.1', port: 0, hathor: true, scrypt: false, dryRun: true, hathorGuard: 'off', startDifficulty: 1, quaiPollMs: 60000, hathorPollMs: 60000 }, fixtureClients());
  await app.start(); await new Promise((r) => setTimeout(r, 300));
  const c = await rpcClient(null, app.sha.port);
  c.send({ id: 1, method: 'mining.subscribe', params: ['t'] });
  const sub = await c.next((m) => m.id === 1);
  assert.equal(sub.result[1].length, 4, 'extranonce1 is 2 bytes in the Hathor layout'); assert.equal(sub.result[2], 4);
  c.send({ id: 2, method: 'mining.authorize', params: [`${ADDR}.w1`, 'd=0.0002'] });
  assert.equal((await c.next((m) => m.id === 2)).result, true);
  assert.deepEqual((await c.next((m) => m.method === 'mining.set_difficulty')).params, [0.0002]);
  const n = (await c.next((m) => m.method === 'mining.notify')).params;
  assert.equal(n.length, 9); assert.equal(n[1].length, 64); assert.match(n[5], /^[0-9a-f]{8}$/); assert.equal(n[8], true);
  assert.ok(n[2].includes(Buffer.from('Hath').toString('hex')), 'coinb1 carries the Hathor commitment');
  c.send({ id: 3, method: 'mining.submit', params: [`${ADDR}.w1`, 'deadbeef', '00000000', n[7], '00000000'] });
  assert.equal((await c.next((m) => m.id === 3)).error[0], 21, 'unknown job = stale');
  c.send({ id: 4, method: 'mining.submit', params: [`${ADDR}.w1`, n[0], '0000', n[7], '00000000'] });
  assert.equal((await c.next((m) => m.id === 4)).error[0], 20, 'malformed');
  c.send({ id: 5, method: 'mining.submit', params: [`${ADDR}.w1`, n[0], '00000000', n[7], '00000001'] });
  const low = await c.next((m) => m.id === 5);
  assert.ok(low.result === true || low.error[0] === 23);
  c.send({ id: 6, method: 'mining.submit', params: [`${ADDR}.w1`, n[0], '00000000', n[7], '00000001'] });
  assert.equal((await c.next((m) => m.id === 6)).error[0], 22, 'duplicate');
  c.close(); await app.stop();
});

test('CPU miner against the local pool: shares accepted, none submitted upstream (real templates, impossible targets)', { timeout: 120000 }, async () => {
  const r = await selftest({ shares: 3, log: () => {} });
  assert.equal(r.ok, true);
  assert.ok(r.snap.shares.accepted >= 3); assert.equal(r.snap.shares.rejected, 0);
  assert.equal(r.snap.lanes.quai.submitted, 0); assert.equal(r.snap.lanes.hathor.submitted, 0);
});

test('Quai target hit: block bytes sent to quai_submitShaBlock, honest log, no payment claim; Hathor block passes hathor-core rules', async () => {
  const sha = fx('quai-sha-template.json').result; sha.target = 'ff'.repeat(32); // every hash qualifies
  const hraw = fx('hathor-template.json'); hraw.weight = 0; // target 2^256: every hash is a Hathor hit (weight 1 was a coin flip that depended on the fixture bytes)
  const calls = { quai: [], hathor: [] };
  const quai = new QuaiClient({ fetchImpl: async (url, o) => { const b = JSON.parse(o.body); calls.quai.push(b); return { ok: true, json: async () => ({ result: b.method === 'quai_getBlockTemplate' ? sha : { hash: '0x' + '11'.repeat(32), status: '0x1' } }) }; } });
  const hathor = new HathorClient({ fetchImpl: async (url, o) => { if (o?.method === 'POST') { calls.hathor.push(JSON.parse(o.body)); return { ok: true, text: async () => '{"result":true}' }; } return { ok: true, json: async () => structuredClone(hraw) }; } });
  const app = new MinerApp({ quaiAddress: ADDR, allowTestAddress: true, host: '127.0.0.1', port: 0, hathor: true, scrypt: false, hathorGuard: 'off', startDifficulty: 1, quaiPollMs: 60000, hathorPollMs: 60000 }, { quai, hathor });
  await app.start(); await new Promise((r) => setTimeout(r, 300));
  assert.equal(calls.quai[0].params[0].rules[0], 'sha', 'powType goes inside rules'); assert.equal(calls.quai[0].params[0].coinbase, ADDR);
  const c = await rpcClient(null, app.sha.port);
  c.send({ id: 1, method: 'mining.subscribe', params: [] }); await c.next((m) => m.id === 1);
  c.send({ id: 2, method: 'mining.authorize', params: [`${ADDR}.w`, 'd=1000000'] }); await c.next((m) => m.id === 2);
  const n = (await c.next((m) => m.method === 'mining.notify')).params;
  c.send({ id: 3, method: 'mining.submit', params: [`${ADDR}.w`, n[0], '01020304', n[7], '00000007'] });
  await c.next((m) => m.id === 3); await new Promise((r) => setTimeout(r, 200));
  const sub = calls.quai.find((x) => x.method === 'quai_submitShaBlock');
  assert.ok(sub, 'submitted'); assert.match(sub.params[0], /^0x[0-9a-f]+$/);
  const raw = Buffer.from(sub.params[0].slice(2), 'hex'); assert.equal(raw[80], 1, 'tx count 1'); assert.equal(raw.length, 81 + sha.coinb1.length / 2 + 42 + sha.coinb2.length / 2 - 30, 'header + count + coinbase, same length as the Quai coinbase');
  assert.equal(calls.hathor.length, 1, 'hathor block submitted');
  const v = verifyBlock(Buffer.from(calls.hathor[0].hexdata, 'hex'));
  assert.equal(v.powOk, true); assert.equal(parseTag(v.block.data), ADDR.toLowerCase(), 'on-chain tag = miner Quai address');
  const snap = app.snapshot();
  assert.equal(snap.lanes.quai.accepted, 1); assert.match(snap.lanes.quai.last, /payment is not confirmed/); assert.equal(snap.lanes.hathor.accepted, 1);
  c.close(); await app.stop();
});

test('dryRun never submits even when the target is met', async () => {
  const sha = fx('quai-sha-template.json').result; sha.target = 'ff'.repeat(32);
  let submits = 0;
  const quai = new QuaiClient({ fetchImpl: async (u, o) => { const b = JSON.parse(o.body); if (b.method !== 'quai_getBlockTemplate') submits++; return { ok: true, json: async () => ({ result: sha }) }; } });
  const app = new MinerApp({ quaiAddress: ADDR, allowTestAddress: true, host: '127.0.0.1', port: 0, scrypt: false, hathor: false, dryRun: true, startDifficulty: 1, quaiPollMs: 60000 }, { quai });
  await app.start(); await new Promise((r) => setTimeout(r, 200));
  const c = await rpcClient(null, app.sha.port);
  c.send({ id: 1, method: 'mining.subscribe', params: [] }); const sub = await c.next((m) => m.id === 1);
  assert.equal(sub.result[1].length, 8, 'Quai-only layout uses 4-byte extranonce1');
  c.send({ id: 2, method: 'mining.authorize', params: [`${ADDR}.w`, 'd=1000000'] }); await c.next((m) => m.id === 2);
  const n = (await c.next((m) => m.method === 'mining.notify')).params;
  c.send({ id: 3, method: 'mining.submit', params: [`${ADDR}.w`, n[0], '01020304', n[7], '00000007'] }); await c.next((m) => m.id === 3);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(submits, 0); assert.equal(app.snapshot().lanes.quai.hits, 1);
  c.close(); await app.stop();
});

test('tag helpers: 23 bytes, round trip, rejects bad addresses', () => {
  const t = quaiTag(ADDR); assert.equal(t.length, 23); assert.equal(parseTag(t), ADDR.toLowerCase());
  assert.equal(parseTag(Buffer.from('nope')), null); assert.throws(() => quaiTag('0x12'));
});

test('payout list: groups blocks per Quai address, 10% share, QUAI at the given prices, no sending', async () => {
  const A = 'HG4Frrn5xoZw93d3ZRoB6rfKnaqJoEiKz1';
  const hist = { has_next: false, history: [{ tx_id: 'b1', timestamp: 100, version: 3 }, { tx_id: 'b2', timestamp: 90, version: 3 }, { tx_id: 'b3', timestamp: 80, version: 3 }, { tx_id: 't1', timestamp: 70, version: 1 }] };
  const tx = (data) => ({ tx: { outputs: [{ value: 800, token_data: 0, decoded: { address: A } }], data: data ? data.toString('base64') : '' } });
  const f = async (url) => ({ ok: true, json: async () => (url.includes('/address/history') ? hist : url.endsWith('b3') ? tx(null) : tx(quaiTag(ADDR))) });
  const blocks = await listBlocks({ address: A, explorer: 'x', node: 'y', fetchImpl: f });
  assert.equal(blocks.length, 3);
  const p = computePayouts(blocks, { htrUsd: 0.002, quaiUsd: 0.04, at: 'now', source: 's' }, 10);
  assert.equal(p.rows.length, 1); assert.equal(p.rows[0].htrFound, 16); assert.equal(p.rows[0].htrOwed, 1.6); assert.equal(p.rows[0].quaiOwed, 0.08);
  assert.equal(p.untaggedBlocks.length, 1); assert.match(toCsv(p), /^quai_address,htr_found/);
});
