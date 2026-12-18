import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { HeaderScanner } from '../src/lib/sha256d-fast.mjs';
import { checkQuaiAddress, toChecksum } from '../src/address.mjs';
import { parseAllow, ConnPolicy, validEnvelope, cleanWorker } from '../src/security.mjs';
import { StratumServer } from '../src/pool/server.mjs';
import { MinerApp } from '../src/app.mjs';

const ADDR = '0x00606Ee2fF3A26B20213906a41aa8CAfCB251237';
const sha = (b) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest();

test('fast midstate sha256d equals node:crypto for random headers and nonces (including nonce >= 2^31)', () => {
  for (let r = 0; r < 20; r++) {
    const header = randomBytes(80); const sc = new HeaderScanner(header);
    for (const n of [0, 1, 255, 256, 65535, 0x7fffffff, 0x80000000, 0xffffffff, Math.floor(Math.random() * 2 ** 32)]) {
      const h = Buffer.from(header); h.writeUInt32LE(n >>> 0, 76);
      const want = sha(h);
      assert.equal(sc.digest(n).toString('hex'), want.toString('hex'));
      assert.equal(sc.top(n), want.readUInt32LE(28));
    }
  }
});

test('Quai address checksum: lowercase is refused with the exact checksummed spelling, wrong case is refused, correct case passes', () => {
  assert.equal(checkQuaiAddress(ADDR).ok, true);
  const low = checkQuaiAddress(ADDR.toLowerCase()); assert.equal(low.ok, false); assert.equal(low.suggestion, ADDR);
  const k = ADDR.search(/[a-fA-F]/, 2), flip = ADDR[k] === ADDR[k].toUpperCase() ? ADDR[k].toLowerCase() : ADDR[k].toUpperCase(), typo = ADDR.slice(0, k) + flip + ADDR.slice(k + 1); const t = checkQuaiAddress(typo); assert.equal(t.ok, false); assert.match(t.reason, /checksum/); assert.equal(t.suggestion, ADDR);
  assert.equal(checkQuaiAddress('0x' + '11'.repeat(20)).ok, false, 'not a Cyprus-1 address (needs 0x00 prefix)');
  assert.equal(checkQuaiAddress('nope').ok, false); assert.equal(checkQuaiAddress(null).ok, false);
  assert.equal(toChecksum(ADDR.toLowerCase()), ADDR);
  assert.throws(() => new MinerApp({ quaiAddress: ADDR.toLowerCase(), host: '127.0.0.1', port: 0 }), /Use 0x00606Ee2/);
});

test('allowlist: CIDR and single IPs, IPv4-mapped IPv6, typos throw', () => {
  const ok = parseAllow(['192.168.1.0/24', '10.0.0.5', '::1']);
  assert.equal(ok('192.168.1.77'), true); assert.equal(ok('::ffff:192.168.1.9'), true); assert.equal(ok('192.168.2.1'), false); assert.equal(ok('10.0.0.5'), true); assert.equal(ok('10.0.0.6'), false); assert.equal(ok('::1'), true);
  assert.equal(parseAllow([])('8.8.8.8'), true);
  assert.throws(() => parseAllow(['192.168.1.0/99'])); assert.throws(() => parseAllow(['lan']));
});

test('envelope and worker-name validation', () => {
  assert.equal(validEnvelope({ id: 1, method: 'mining.submit', params: [] }), true);
  for (const bad of [null, [], 'x', { method: 5 }, { method: 'a'.repeat(65) }, { method: 'm', id: {} }, { method: 'm', params: {} }, { method: 'm', params: new Array(17).fill(1) }]) assert.equal(validEnvelope(bad), false);
  assert.equal(cleanWorker('rig-1.a_b'), 'rig-1.a_b'); assert.equal(cleanWorker('<script>x</script>'), '_script_x__script_'); assert.equal(cleanWorker('x'.repeat(200)).length, 64);
});

function connect(port) { return new Promise((resolve) => { const s = net.connect(port, '127.0.0.1', () => resolve(s)); s.on('error', () => {}); }); }
const closed = (s) => new Promise((r) => { if (s.destroyed || s.readyState === 'closed') return r(); s.once('close', r); s.once('end', () => s.destroy()); setTimeout(r, 12000).unref(); });

test('server limits: per-IP cap, oversize line, message rate and the unauthorised deadline all drop the connection', async () => {
  const srv = new StratumServer({ host: '127.0.0.1', port: 0, limits: { maxPerIp: 2, maxLineBytes: 512, maxMsgPerSec: 20, authDeadlineMs: 400 } });
  await srv.listen();
  const a = await connect(srv.port), b = await connect(srv.port), c = await connect(srv.port);
  await closed(c); assert.equal(srv.policy.refused.perIp, 1, 'third connection from one address refused');
  a.write('x'.repeat(600)); await closed(a); assert.equal(srv.policy.refused.oversize, 1);
  const d = await connect(srv.port); for (let i = 0; i < 40; i++) d.write('{"id":1,"method":"mining.subscribe","params":[]}\n'); await closed(d); assert.equal(srv.policy.refused.rate >= 1, true);
  await closed(b); // never authorizes: dropped after the deadline (the sweep runs every 5 s)
  assert.equal(srv.policy.refused.unauth >= 1, true);
  assert.equal(srv.policy.total, 0); await srv.close();
}, { timeout: 20000 });

test('malformed stratum input is ignored, never crashes the pool', async () => {
  const srv = new StratumServer({ host: '127.0.0.1', port: 0 }); await srv.listen();
  const s = await connect(srv.port);
  for (const line of ['not json', '[]', '"str"', '{"method":5}', '{"id":{},"method":"mining.authorize"}', '{"id":1,"method":"mining.authorize","params":{"a":1}}', '{"id":2,"method":"mining.submit","params":[1,2,3,4,5,6,7]}', '{"id":3,"method":"mining.configure","params":"x"}', '{"id":4,"method":"mining.subscribe","params":[]}']) s.write(line + '\n');
  const got = await new Promise((r) => { let buf = ''; s.on('data', (d) => { buf += d; if (buf.includes('"id":4')) r(buf); }); });
  assert.match(got, /"id":4/); s.destroy(); await srv.close();
});

import { checkHathorAddress } from '../src/hathor/address.mjs';
import { HARTII_HATHOR_ADDRESS } from '../src/constants.mjs';

test('hathorPayout: hartii (default) pins the on-chain address to Hartii and ignores a config override; own needs a valid Hathor address', () => {
  assert.equal(HARTII_HATHOR_ADDRESS, 'HG4Frrn5xoZw93d3ZRoB6rfKnaqJoEiKz1');
  assert.equal(checkHathorAddress(HARTII_HATHOR_ADDRESS).ok, true);
  assert.equal(checkHathorAddress('HG4Frrn5xoZw93d3ZRoB6rfKnaqJoEiKz2').ok, false, 'checksum');
  assert.equal(checkHathorAddress('1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2').ok, false, 'a Bitcoin address is not accepted');
  const base = { quaiAddress: ADDR, allowTestAddress: true, host: '127.0.0.1', port: 0, hathor: true };
  const a = new MinerApp({ ...base, hathorAddress: 'HNotUsedHereBecauseHartiiModeIgnoresIt' });
  assert.equal(a.cfg.hathorPayout, 'hartii'); assert.equal(a.cfg.hathorAddress, HARTII_HATHOR_ADDRESS);
  assert.throws(() => new MinerApp({ ...base, hathorPayout: 'own' }), /valid hathorAddress/);
  assert.throws(() => new MinerApp({ ...base, hathorPayout: 'own', hathorAddress: 'HG4Frrn5xoZw93d3ZRoB6rfKnaqJoEiKz2' }), /checksum/);
  const own = new MinerApp({ ...base, hathorPayout: 'own', hathorAddress: HARTII_HATHOR_ADDRESS });
  assert.equal(own.cfg.hathorPayout, 'own');
});
