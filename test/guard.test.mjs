import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HathorGuard, classifyReject } from '../src/guard.mjs';
import { Notifier } from '../src/notify.mjs';
import { ProofLog, quaiLinks } from '../src/proofs.mjs';
import { keccak256 } from '../src/lib/keccak.mjs';
import { buildJob } from '../src/pool/jobs.mjs';
import { parseCoinbase, compareCoinbases } from '../src/quai/coinbase-check.mjs';
import { parseTemplate } from '../src/hathor/block.mjs';

const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));

test('keccak256 vectors (empty string, ethash epoch-1 seed)', () => {
  assert.equal(keccak256('').toString('hex'), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(keccak256(Buffer.alloc(32)).toString('hex'), '290decd9548b62a8d60345a988386fc84ba6bc95484008f6362f93160ef3e563');
});

test('classifyReject: structure vs stale vs transport', () => {
  assert.equal(classifyReject('Quai RPC quai_submitShaBlock: invalid auxpow signature'), 'structure');
  assert.equal(classifyReject('failed to extract seal hash from SHA256d block: x'), 'structure');
  assert.equal(classifyReject('could not get the pending block body for cache key 0x1'), 'stale');
  assert.equal(classifyReject('Quai RPC HTTP 502'), 'transport');
  assert.equal(classifyReject('something odd'), 'other');
});

test('guard: control accepted + commitment structure reject -> disabled, persisted-style state, never re-enabled by itself', () => {
  const ev = []; const g = new HathorGuard({ onEvent: (e) => ev.push(e) });
  assert.equal(g.armForJob(2), true); assert.equal(g.armForJob(3), false, 'A/B alternates');
  g.record({ commit: false, accepted: true });
  const r = g.record({ commit: true, accepted: false, error: 'invalid auxpow signature' });
  assert.equal(r.tripped, true); assert.equal(g.state, 'disabled');
  assert.equal(g.armForJob(2), false); assert.equal(g.laneOn, false);
  assert.equal(ev.at(-1).type, 'tripped');
  g.record({ commit: false, accepted: true }); assert.equal(g.state, 'disabled');
});

test('guard: first structure reject without a control goes suspect (Quai-only), a control accept retests, second reject trips', () => {
  const g = new HathorGuard();
  g.record({ commit: true, accepted: false, error: 'failed to extract scriptSig' });
  assert.equal(g.state, 'suspect'); assert.equal(g.armForJob(2), false);
  g.record({ commit: false, accepted: true }); assert.equal(g.state, 'trial');
  g.record({ commit: true, accepted: false, error: 'failed to extract scriptSig' });
  assert.equal(g.state, 'disabled');
});

test('guard: stale rejects never trip; proveAfter accepted commitment submits -> proven (always on)', () => {
  const g = new HathorGuard({ proveAfter: 2 });
  for (let i = 0; i < 5; i++) g.record({ commit: true, accepted: false, error: 'could not get the pending block body' });
  assert.equal(g.state, 'trial');
  g.record({ commit: true, accepted: true }); g.record({ commit: true, accepted: true });
  assert.equal(g.state, 'proven'); assert.equal(g.armForJob(3), true);
});

test('guard persists to its file and survives a restart (disabled stays disabled)', async () => {
  const { mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const file = join(mkdtempSync(join(tmpdir(), 'hm-')), 'guard.json');
  const g = new HathorGuard({ file }); g.record({ commit: false, accepted: true }); g.record({ commit: true, accepted: false, error: 'invalid auxpow signature' });
  const g2 = new HathorGuard({ file }); assert.equal(g2.state, 'disabled'); g2.reset(); assert.equal(new HathorGuard({ file }).state, 'trial');
});

test('buildJob: guard arm without commitment keeps the layout, drops the Hath magic; committed job passes the static structure gate', () => {
  const quai = fx('quai-sha-template.json').result, hathor = parseTemplate(fx('hathor-template.json'));
  const on = buildJob({ id: '1', quai, hathor, hathorEnabled: true, commit: true });
  const off = buildJob({ id: '2', quai, hathor, hathorEnabled: true, commit: false });
  assert.equal(on.hathorActive, true); assert.equal(off.hathorActive, false); assert.equal(off.hathorSkipReason, 'guard');
  assert.equal(on.coinb1.length, off.coinb1.length); assert.equal(on.en1Size, off.en1Size);
  assert.ok(on.coinb1.includes(Buffer.from('Hath').toString('hex'))); assert.ok(!off.coinb1.includes(Buffer.from('Hath').toString('hex')));
  const orig = Buffer.from(quai.coinb1 + '00'.repeat(12) + quai.coinb2, 'hex');
  const p = parseCoinbase(orig); assert.equal(p.extraLen, 42); assert.equal(p.height, quai.height);
  const bad = Buffer.from(orig); bad[p.extraOffset - 1] = 0x29; // corrupt the push length
  assert.equal(compareCoinbases(orig, bad).ok, false);
});

test('notifier: first find immediate, a burst inside a minute becomes one batch, urgent bypasses', () => {
  let t = 1000; const out = []; const n = new Notifier({ command: ['x'], now: () => t, run: (a, b) => out.push([a, b]) });
  n.push({ title: 'A', body: '1' }); assert.equal(out.length, 1);
  n.push({ title: 'B', body: '2' }); n.push({ title: 'C', body: '3' }); assert.equal(out.length, 1);
  t += 61_000; n.flush(); assert.equal(out.length, 2); assert.match(out[1][0], /2 network finds/);
  n.push({ title: 'D', body: '4' }); assert.equal(out.length, 2); n.push({ title: 'H', body: 'hathor', urgent: true }); assert.equal(out.length, 3);
  n.close();
});

test('proof log + explorer links', () => {
  const p = new ProofLog(null); const e = p.append({ kind: 'quai-workshare', hash: '0xabc' });
  assert.equal(p.entries.length, 1); assert.ok(e.at);
  assert.deepEqual(quaiLinks({ hash: '0xabc', address: '0x1' }), ['https://quaiscan.io/block/0xabc', 'https://quaiscan.io/address/0x1']);
});
