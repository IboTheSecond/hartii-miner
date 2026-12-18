// Review pass 1 (0.3.1): payee correctness, endpoint trust, terminal safety, outbound hosts.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync, readdirSync, statSync, mkdtempSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MinerApp } from '../src/app.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { HathorClient } from '../src/hathor/client.mjs';
import { HARTII_HATHOR_ADDRESS, DEFAULT_TEST_QUAI_ADDRESS } from '../src/constants.mjs';
import { EXAMPLE_CONFIG } from '../src/config.mjs';
import { addressScript } from '../src/hathor/address.mjs';
import { unsafeEndpoint, printable } from '../src/security.mjs';
import { renderTable } from '../src/ui.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));
const MINE = '0x00fdE5c1f1a4B1c8A0b3D0F5b7B2e6a9C1d3E4f5'; // shape only; checksum skipped below
const TEST = DEFAULT_TEST_QUAI_ADDRESS;
const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });

test('payee: the Hartii Hathor address is pinned, and it is the only Hathor address literal anywhere in src/ and scripts/', () => {
  assert.equal(HARTII_HATHOR_ADDRESS, 'HG4Frrn5xoZw93d3ZRoB6rfKnaqJoEiKz1');
  assert.notEqual(HARTII_HATHOR_ADDRESS, 'HS7GBbGjgXMgkqZ9Jhb8deSfNkuiv1QuQK', 'the unreviewed commit 0c336e8 address must never come back');
  const found = new Set();
  for (const f of [...walk(join(root, 'src')), ...walk(join(root, 'scripts'))].filter((p) => /\.(mjs|json)$/.test(p))) for (const m of readFileSync(f, 'utf8').matchAll(/\bH[1-9A-HJ-NP-Za-km-z]{33}\b/g)) found.add(m[0]);
  assert.deepEqual([...found], [HARTII_HATHOR_ADDRESS]);
});

test('payee: hartii mode asks the Hathor node for the pinned address whatever the config says; own mode uses the miner\'s validated address', async () => {
  const urls = [];
  const hraw = fx('hathor-template.json');
  const hathor = new HathorClient({ fetchImpl: async (u) => { urls.push(u); return { ok: true, json: async () => structuredClone(hraw) }; } });
  const quai = new QuaiClient({ fetchImpl: async () => ({ ok: true, json: async () => ({ result: fx('quai-sha-template.json').result }) }) });
  const base = { quaiAddress: TEST, allowTestAddress: true, host: '127.0.0.1', port: 0, hathor: true, scrypt: false, kawpow: false, quaiPollMs: 60_000, hathorPollMs: 60_000, hathorGuard: 'off' };
  for (const evil of ['HS7GBbGjgXMgkqZ9Jhb8deSfNkuiv1QuQK', 'whatever', null]) {
    const app = new MinerApp({ ...base, hathorAddress: evil, hathorPayout: 'hartii' }, { quai, hathor });
    assert.equal(app.cfg.hathorAddress, HARTII_HATHOR_ADDRESS);
    await app.start(); await new Promise((r) => setTimeout(r, 120)); await app.stop();
  }
  assert.ok(urls.length >= 3 && urls.every((u) => u.includes(`address=${HARTII_HATHOR_ADDRESS}`)), urls.join('\n'));
  assert.equal(new MinerApp({ ...base, hathorAddress: 'HS7GBbGjgXMgkqZ9Jhb8deSfNkuiv1QuQK', hathorPayout: 'own' }, { quai, hathor }).cfg.hathorAddress, 'HS7GBbGjgXMgkqZ9Jhb8deSfNkuiv1QuQK', 'own mode: the miner\'s own validated address');
  // an unknown payout mode value falls back to hartii, never to a config address
  assert.equal(new MinerApp({ ...base, hathorAddress: 'HS7GBbGjgXMgkqZ9Jhb8deSfNkuiv1QuQK', hathorPayout: 'OWN ' }, { quai, hathor }).cfg.hathorAddress, HARTII_HATHOR_ADDRESS);
});

test('payee: the Hathor client refuses a template whose reward script does not pay the requested address, then tries the next node', async () => {
  const good = fx('hathor-template.json');
  const other = structuredClone(good); other.outputs[0].script = Buffer.from(addressScript('HS7GBbGjgXMgkqZ9Jhb8deSfNkuiv1QuQK') ?? Buffer.alloc(0)).toString('base64');
  const empty = structuredClone(good); empty.outputs[0].script = '';
  const answers = { 'http://evil/': other, 'http://empty/': empty, 'http://good/': good };
  const asked = [];
  const c = new HathorClient({ node: ['http://evil', 'http://empty', 'http://good'], fetchImpl: async (u) => { const n = u.split('/get_block_template')[0] + '/'; asked.push(n); return { ok: true, json: async () => structuredClone(answers[n]) }; } });
  const t = await c.getTemplate({ address: HARTII_HATHOR_ADDRESS, tag: null });
  assert.equal(t.endpoint, 'http://good'); assert.deepEqual(asked, ['http://evil/', 'http://empty/', 'http://good/']);
  const bad = new HathorClient({ node: ['http://evil'], fetchImpl: async () => ({ ok: true, json: async () => structuredClone(other) }) });
  await assert.rejects(() => bad.getTemplate({ address: HARTII_HATHOR_ADDRESS }), /does not pay/);
  assert.equal(addressScript('nope'), null);
});

test('payee: every Quai template request, on every lane, every refresh and every fallback endpoint, carries the miner\'s own address', async () => {
  const bodies = [];
  const tpl = { sha: fx('quai-sha-template.json').result, scrypt: fx('quai-scrypt-template.json').result, kawpow: fx('quai-kawpow-template.json').result };
  let n = 0;
  const quai = new QuaiClient({ rpc: ['http://127.0.0.1:1/a', 'http://127.0.0.1:1/b'], fetchImpl: async (u, o) => {
    const b = JSON.parse(o.body); bodies.push({ u, b });
    if (u.endsWith('/a') && n++ % 2 === 0) throw new Error('down');
    return { ok: true, json: async () => ({ result: { ...tpl[b.params[0].rules[0]], quairoot: `r${n}` } }) };
  } });
  const hathor = new HathorClient({ fetchImpl: async () => ({ ok: true, json: async () => fx('hathor-template.json') }) });
  const app = new MinerApp({ quaiAddress: TEST, allowTestAddress: true, host: '127.0.0.1', port: 0, scryptPort: 0, quaiPollMs: 40, hathorPollMs: 60_000 }, { quai, hathor });
  await app.start();
  const gpu = net.connect(app.kaw.port, '127.0.0.1'); gpu.write(JSON.stringify({ id: 1, method: 'mining.subscribe', params: [] }) + '\n' + JSON.stringify({ id: 2, method: 'mining.authorize', params: [`${TEST}.g`, 'x'] }) + '\n');
  await new Promise((r) => setTimeout(r, 500)); gpu.destroy(); await app.stop();
  const t = bodies.filter((x) => x.b.method === 'quai_getBlockTemplate');
  const lanes = new Set(t.map((x) => x.b.params[0].rules[0])), eps = new Set(t.map((x) => x.u));
  assert.deepEqual([...lanes].sort(), ['kawpow', 'scrypt', 'sha']); assert.equal(eps.size, 2, 'fallback endpoint was used');
  assert.ok(t.length > 6 && t.every((x) => x.b.params[0].coinbase === TEST), 'coinbase param is always the configured address');
});

test('payee: Hartii\'s test address is refused for a real run (app, doctor, CLI) and the init template has no address', () => {
  assert.equal(EXAMPLE_CONFIG.quaiAddress, '');
  const base = { host: '127.0.0.1', port: 0 };
  assert.throws(() => new MinerApp({ ...base, quaiAddress: TEST }), /public test address/);
  assert.throws(() => new MinerApp({ ...base, quaiAddress: TEST.toLowerCase(), skipAddressCheck: true }), /public test address/);
  assert.doesNotThrow(() => new MinerApp({ ...base, quaiAddress: TEST, dryRun: true }));
  const home = mkdtempSync(join(tmpdir(), 'hm-')), cfg = join(home, 'config.json');
  writeFileSync(cfg, JSON.stringify({ quaiAddress: TEST }));
  const r = spawnSync(process.execPath, [join(root, 'src/cli.mjs'), 'start', '--config', cfg, '--host', '127.0.0.1', '--port', '0'], { encoding: 'utf8', timeout: 15000, env: { ...process.env, HARTII_MINER_HOME: home } });
  assert.equal(r.status, 2, r.stderr + r.stdout); assert.match(r.stderr, /public test address/);
  const none = spawnSync(process.execPath, [join(root, 'src/cli.mjs'), 'start', '--config', join(home, 'missing.json')], { encoding: 'utf8', timeout: 15000, env: { ...process.env, HARTII_MINER_HOME: home } });
  assert.equal(none.status, 2); assert.match(none.stderr, /No Quai payout address/);
});

test('trust: plain http node endpoints are only allowed on loopback and private networks', () => {
  for (const ok of ['https://rpc.quai.network/cyprus1', 'http://127.0.0.1:8610', 'http://localhost:8610', 'http://192.168.1.20:8610', 'http://10.0.0.5', 'http://172.20.1.1', 'http://mynode.local:8610']) assert.equal(unsafeEndpoint(ok), null, ok);
  for (const bad of ['http://rpc.quai.network/cyprus1', 'http://8.8.8.8', 'http://172.32.0.1', 'ftp://x', 'not a url', 'http://192.168.1.1.evil.com']) assert.ok(unsafeEndpoint(bad), bad);
  assert.equal(unsafeEndpoint('wss://x.example/ws', { ws: true }), null); assert.ok(unsafeEndpoint('ws://example.com/ws', { ws: true })); assert.equal(unsafeEndpoint('ws://127.0.0.1:8200', { ws: true }), null);
  const base = { quaiAddress: TEST, dryRun: true, host: '127.0.0.1', port: 0 };
  assert.throws(() => new MinerApp({ ...base, quaiRpc: 'http://rpc.example.com' }), /quaiRpc.*plain text/);
  assert.throws(() => new MinerApp({ ...base, hathorNode: ['https://ok.example', 'http://node.example.com'] }), /hathorNode/);
  assert.throws(() => new MinerApp({ ...base, quaiWs: 'ws://example.com' }), /quaiWs/);
});

test('terminal safety: control characters from a node or miner cannot reach the screen', () => {
  assert.equal(printable('a\x1b[2Jb\rc\x07'), 'a?[2Jb?c?');
  const lane = { height: 1, lastTemplateAt: 0, hits: 0, submitted: 0, accepted: 0, rejected: 0, last: 'x\x1b[31mRED' };
  const out = renderTable({ at: 1, uptimeSec: 1, quaiAddress: MINE, ports: { sha: 1, scrypt: null, kawpow: null }, workers: [], shaHashrate: 0, scryptHashrate: 0, shares: { accepted: 0, rejected: 0 }, lanes: { quai: lane, quaiScrypt: lane, quaiKawpow: lane, hathor: lane }, hathorJob: null, est: {}, logs: ['\x1b]0;pwned\x07'] });
  assert.ok(!/[\x1b\x07]/.test(out));
  const app = new MinerApp({ quaiAddress: TEST, dryRun: true, host: '127.0.0.1', port: 0 }); app.log('\x1b[2Jhi'); assert.ok(!app.logs.at(-1).includes('\x1b'));
});

test('privacy: the only hosts this program can contact are the documented ones', () => {
  const allowed = new Set(['rpc.quai.network', 'node1.mainnet.hathor.network', 'node2.mainnet.hathor.network', 'explorer-service.mainnet.hathor.network', 'api.coingecko.com', 'quaiscan.io', 'explorer.hathor.network',
    'api.blockchain.info', 'api.blockchair.com', 'public-node.rsk.co']);
  const hosts = new Set();
  for (const f of [...walk(join(root, 'src')), ...walk(join(root, 'scripts'))].filter((p) => p.endsWith('.mjs'))) for (const m of readFileSync(f, 'utf8').matchAll(/(?:https?|wss?):\/\/([a-z0-9.-]+\.[a-z]{2,})/gi)) hosts.add(m[1].toLowerCase());
  assert.deepEqual([...hosts].filter((h) => !allowed.has(h)), [], 'a new outbound host must be reviewed and documented in the README');
});
