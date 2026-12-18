import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { MinerApp } from '../src/app.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { HathorClient } from '../src/hathor/client.mjs';

const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));
const ADDR = '0x00606Ee2fF3A26B20213906a41aa8CAfCB251237';

function rpc(port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1'); let buf = ''; const msgs = []; const waiters = []; sock.setEncoding('utf8');
    sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { msgs.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); waiters.splice(0).forEach((w) => w()); } });
    const next = async (p) => { for (;;) { const i = msgs.findIndex(p); if (i >= 0) return msgs.splice(i, 1)[0]; await new Promise((r) => waiters.push(r)); } };
    sock.on('connect', () => resolve({ send: (o) => sock.write(JSON.stringify(o) + '\n'), next, close: () => sock.destroy() }));
  });
}

test('end to end: node refuses commitment submits for a structure reason -> guard trips, lane off, proof + urgent notify, new job has no commitment', async () => {
  const sha = fx('quai-sha-template.json').result; sha.target = 'ff'.repeat(32);
  const quai = new QuaiClient({ fetchImpl: async (u, o) => { const b = JSON.parse(o.body); if (b.method === 'quai_getBlockTemplate') return { ok: true, json: async () => ({ result: sha }) }; return { ok: true, json: async () => ({ error: { message: 'invalid auxpow signature' } }) }; } });
  const hathor = new HathorClient({ fetchImpl: async () => ({ ok: true, json: async () => fx('hathor-template.json') }) });
  const sent = [];
  const app = new MinerApp({ quaiAddress: ADDR, allowTestAddress: true, host: '127.0.0.1', port: 0, hathor: true, scrypt: false, hathorGuard: 'always', startDifficulty: 1, quaiPollMs: 60000, hathorPollMs: 60000, notify: { command: ['x'] } }, { quai, hathor });
  app.notifier.run = (t, b, tag) => sent.push({ t, b, tag });
  await app.start(); await new Promise((r) => setTimeout(r, 300));
  const c = await rpc(app.sha.port);
  c.send({ id: 1, method: 'mining.subscribe', params: [] }); await c.next((m) => m.id === 1);
  c.send({ id: 2, method: 'mining.authorize', params: [`${ADDR}.w`, 'd=1000000'] }); await c.next((m) => m.id === 2);
  const n = (await c.next((m) => m.method === 'mining.notify')).params;
  assert.ok(n[2].includes(Buffer.from('Hath').toString('hex')), 'commitment on');
  for (const nonce of ['00000001', '00000002']) { c.send({ id: 9, method: 'mining.submit', params: [`${ADDR}.w`, n[0], '01020304', n[7], nonce] }); await c.next((m) => m.id === 9); await new Promise((r) => setTimeout(r, 150)); }
  assert.equal(app.guard.state, 'disabled'); assert.equal(app.lanes.quai.rejected, 2);
  assert.ok(app.proofs.entries.some((e) => e.kind === 'guard-tripped')); assert.ok(app.proofs.entries.filter((e) => e.kind === 'quai-rejected').length === 2);
  assert.ok(sent.some((s) => s.tag === 'warning' && /DISABLED/.test(s.t)));
  const n2 = (await c.next((m) => m.method === 'mining.notify')).params;
  assert.ok(!n2[2].includes(Buffer.from('Hath').toString('hex')), 'republished job carries no commitment');
  c.close(); await app.stop();
});
