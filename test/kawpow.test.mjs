import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { MinerApp } from '../src/app.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { HathorClient } from '../src/hathor/client.mjs';
import { buildKawJob, kawBlockHex, kawNotifyParams } from '../src/kawpow/jobs.mjs';
import { seedHash, epochOf, finalDigest, digestToBig, diffToTargetHex, targetToDiff } from '../src/kawpow/kawpow.mjs';
import { keccak256 } from '../src/lib/keccak.mjs';
import { rev } from '../src/lib/btc.mjs';

const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));
const ADDR = '0x00606Ee2fF3A26B20213906a41aa8CAfCB251237';

test('seed hash: epoch 0 is zero, epoch 1 is keccak256(zero), chain of keccaks; epoch = height / 7500', () => {
  assert.equal(seedHash(0).toString('hex'), '00'.repeat(32));
  assert.equal(seedHash(1).toString('hex'), '290decd9548b62a8d60345a988386fc84ba6bc95484008f6362f93160ef3e563');
  assert.equal(seedHash(2).toString('hex'), keccak256(seedHash(1)).toString('hex'));
  assert.equal(epochOf(4668304), 622);
});

test('real KawPoW template from the public RPC: our coinbase + merkle rebuild matches the node merkleroot; notify has the go-quai shape', () => {
  const q = fx('quai-kawpow-template.json').result;
  const job = buildKawJob({ id: '00000001', quai: q }); // throws if the rebuilt merkle root differs from the node's
  assert.equal(job.input.length, 80); assert.equal(job.headerHash.length, 32);
  const n = kawNotifyParams(job, diffToTargetHex(1), true);
  assert.equal(n.length, 7); assert.equal(n[1].length, 64); assert.equal(n[2].length, 64); assert.equal(n[3].length, 64);
  assert.equal(n[4], true); assert.equal(n[5], q.height); assert.equal(typeof n[5], 'number'); assert.equal(n[6], q.bits);
  assert.equal(n[3], '00000000ff' + '00'.repeat(27), 'difficulty 1 target = KawpowDiff1');
  assert.equal(n[2], seedHash(622).toString('hex'));
  assert.throws(() => buildKawJob({ id: '2', quai: { ...q, merkleroot: '11'.repeat(32) } }), /merkle root/);
});

test('kawpow block bytes: 120-byte header (input80, nonce LE, reversed mix) + tx count + coinbase', () => {
  const q = fx('quai-kawpow-template.json').result; const job = buildKawJob({ id: '1', quai: q });
  const mix = Buffer.from('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff', 'hex');
  const hex = kawBlockHex(job, 0x0102030405060708n, mix); const b = Buffer.from(hex.slice(2), 'hex');
  assert.ok(b.subarray(0, 80).equals(job.input)); assert.equal(b.readBigUInt64LE(80), 0x0102030405060708n);
  assert.ok(b.subarray(88, 120).equals(rev(mix))); assert.equal(b[120], 1); assert.ok(b.subarray(121).equals(job.coinbase));
});

test('difficulty/target conversion round trip and final digest is deterministic', () => {
  assert.ok(Math.abs(targetToDiff(BigInt('0x' + diffToTargetHex(0.05))) - 0.05) < 1e-4);
  const h = Buffer.alloc(32, 7), m = Buffer.alloc(32, 9);
  assert.equal(finalDigest(h, 5n, m).toString('hex'), finalDigest(h, 5n, m).toString('hex'));
  assert.notEqual(finalDigest(h, 5n, m).toString('hex'), finalDigest(h, 6n, m).toString('hex'));
  assert.ok(digestToBig(finalDigest(h, 5n, m)) > 0n);
});

function rpc(port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1'); let buf = ''; const msgs = []; const waiters = []; sock.setEncoding('utf8');
    sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { msgs.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); waiters.splice(0).forEach((w) => w()); } });
    const next = async (p) => { for (;;) { const i = msgs.findIndex(p); if (i >= 0) return msgs.splice(i, 1)[0]; await new Promise((r) => waiters.push(r)); } };
    sock.on('connect', () => resolve({ send: (o) => sock.write(JSON.stringify(o) + '\n'), next, close: () => sock.destroy() }));
  });
}

test('GPU lane end to end: subscribe/authorize/set_target/notify; a share meeting the chain target goes to quai_submitKawpowBlock on the issuing endpoint, with proof + honest log', async () => {
  const tpl = fx('quai-kawpow-template.json').result; tpl.target = 'ff'.repeat(32); // every hash meets the chain target
  const calls = [];
  const quai = new QuaiClient({ rpc: 'http://node-a', fetchImpl: async (url, o) => { const b = JSON.parse(o.body); calls.push({ url, ...b }); return { ok: true, json: async () => ({ result: b.method === 'quai_getBlockTemplate' ? structuredClone(b.params[0].rules[0] === 'kawpow' ? tpl : fx('quai-sha-template.json').result) : { hash: '0x' + '22'.repeat(32), status: '0x0', number: '0x10' } }) }; } });
  const app = new MinerApp({ quaiAddress: ADDR, allowTestAddress: true, host: '127.0.0.1', port: 0, scrypt: false, hathor: false, kawpow: true, startDifficulty: 1, quaiPollMs: 50, hathorPollMs: 60000, hathorGuard: 'off' }, { quai, hathor: new HathorClient({ fetchImpl: async () => { throw new Error('unused'); } }) });
  after(() => app.stop());
  await app.start();
  assert.equal(calls.filter((c) => c.method === 'quai_getBlockTemplate' && c.params[0].rules[0] === 'kawpow').length, 0, 'no template polling while no GPU is connected');
  const c = await rpc(app.kaw.port);
  c.send({ id: 1, method: 'mining.subscribe', params: ['kawpowminer/1'] });
  const sub = await c.next((m) => m.id === 1); assert.equal(sub.result[0], null); assert.match(sub.result[1], /^[0-9a-f]{2}$/);
  c.send({ id: 2, method: 'mining.authorize', params: [`${ADDR}.gpu1`, 'x'] }); assert.equal((await c.next((m) => m.id === 2)).result, true);
  const tgt = await c.next((m) => m.method === 'mining.set_target'); assert.match(tgt.params[0], /^[0-9a-f]{64}$/);
  const n = (await c.next((m) => m.method === 'mining.notify')).params;
  assert.equal(n.length, 7); assert.equal(n[5], tpl.height); assert.equal(n[1].length, 64);
  c.send({ id: 3, method: 'mining.submit', params: [`${ADDR}.gpu1`, 'deadbeef', '0x0000000000000001', n[1], '11'.repeat(32)] });
  assert.equal((await c.next((m) => m.id === 3)).error[0], 21, 'unknown job = stale');
  c.send({ id: 4, method: 'mining.submit', params: [`${ADDR}.gpu1`, n[0], 'zz', n[1], '11'.repeat(32)] });
  assert.equal((await c.next((m) => m.id === 4)).error[0], 20, 'malformed');
  c.send({ id: 5, method: 'mining.submit', params: [`${ADDR}.gpu1`, n[0], '0x00000000000000ab', n[1], '11'.repeat(32)] });
  assert.equal((await c.next((m) => m.id === 5)).result, true);
  c.send({ id: 6, method: 'mining.submit', params: [`${ADDR}.gpu1`, n[0], '0x00000000000000ab', n[1], '11'.repeat(32)] });
  assert.equal((await c.next((m) => m.id === 6)).error[0], 22, 'duplicate');
  await new Promise((r) => setTimeout(r, 150));
  const sub2 = calls.find((x) => x.method === 'quai_submitKawpowBlock'); assert.ok(sub2, 'submitted'); assert.equal(sub2.url, 'http://node-a');
  const raw = Buffer.from(sub2.params[0].slice(2), 'hex'); assert.equal(raw.readBigUInt64LE(80), 0xabn); assert.ok(raw.subarray(88, 120).equals(Buffer.alloc(32, 0x11)));
  const snap = app.snapshot();
  assert.equal(snap.lanes.quaiKawpow.accepted, 1); assert.match(snap.lanes.quaiKawpow.last, /payment is not confirmed/);
  assert.equal(app.proofs.entries.at(-1).lane, 'kawpow'); assert.equal(app.proofs.entries.at(-1).statusName, 'sub');
  c.close();
});
