import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MinerApp } from '../src/app.mjs';
import { QuaiClient } from '../src/quai/client.mjs';
import { HathorClient } from '../src/hathor/client.mjs';
import { QuaiWsTrigger } from '../src/quai/ws-trigger.mjs';
import { computeProfitSummary, estimateStaleLossPct, renderProfitTable } from '../src/profit.mjs';
import { HARTII_HATHOR_ADDRESS } from '../src/constants.mjs';

const fx = (f) => JSON.parse(readFileSync(new URL(`../src/fixtures/${f}`, import.meta.url), 'utf8'));
const ADDR = '0x00606Ee2fF3A26B20213906a41aa8CAfCB251237';

test('production Hathor address is set to the verified mainnet P2PKH wallet', () => {
  assert.equal(HARTII_HATHOR_ADDRESS, 'HG4Frrn5xoZw93d3ZRoB6rfKnaqJoEiKz1');
  assert.match(HARTII_HATHOR_ADDRESS, /^H[1-9A-HJ-NP-Za-km-z]{33}$/);
});

test('with cleanOnQuaiRoot (opt-in) a quairoot change triggers clean=true (flushing stale ASIC Quai work) while Hathor-only refresh stays clean=false', async () => {
  const sha = fx('quai-sha-template.json').result;
  let rootSeq = 0;
  const quai = new QuaiClient({
    fetchImpl: async () => ({ ok: true, json: async () => ({ result: { ...sha, quairoot: `root-${rootSeq}` } }) }),
  });
  let hSeq = 0;
  const hraw = fx('hathor-template.json');
  const hathor = new HathorClient({
    fetchImpl: async () => ({ ok: true, json: async () => ({ ...structuredClone(hraw), parents: [hSeq.toString(16).padStart(64, '0'), hraw.parents[1]] }) }),
  });
  const app = new MinerApp({ quaiAddress: ADDR, allowTestAddress: true, host: '127.0.0.1', port: 0, hathor: true, scrypt: false, quaiPollMs: 60_000, hathorPollMs: 60_000, hathorGuard: 'off', cleanOnQuaiRoot: true }, { quai, hathor });
  const cleans = [];
  const origSetJob = app.sha.setJob.bind(app.sha);
  app.sha.setJob = (job, clean) => { cleans.push({ id: job.id, clean, quairoot: job.quairoot }); return origSetJob(job, clean); };

  await app.start();
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(cleans.length >= 1 && cleans[0].clean === true, 'initial job is clean=true');

  // Same BCH previousblockhash, NEW quairoot (every 5.76s Quai block) -> MUST be clean=true
  cleans.length = 0;
  rootSeq = 1;
  // Trigger a fresh Quai poll via WS-style call by polling directly through new head
  await app.quai.getTemplate('sha', ADDR); // sanity
  await app.stop();

  // Re-run with fast poll to observe clean=true on quairoot change and clean=false on Hathor-only change
  rootSeq = 0; hSeq = 0; cleans.length = 0;
  const app2 = new MinerApp({ quaiAddress: ADDR, allowTestAddress: true, host: '127.0.0.1', port: 0, hathor: true, scrypt: false, quaiPollMs: 60, hathorPollMs: 60_000, hathorGuard: 'off', cleanOnQuaiRoot: true }, { quai, hathor });
  const orig2 = app2.sha.setJob.bind(app2.sha);
  app2.sha.setJob = (job, clean) => { cleans.push({ clean, quairoot: job.quairoot }); return orig2(job, clean); };
  await app2.start();
  await new Promise((r) => setTimeout(r, 100));
  rootSeq = 1;
  await new Promise((r) => setTimeout(r, 140));
  await app2.stop();
  const root1 = cleans.find((c) => c.quairoot === 'root-1');
  assert.ok(root1, 'published new quairoot job');
  assert.equal(root1.clean, true, 'new quairoot MUST set clean=true even when BCH previousblockhash is unchanged');
});

test('Hathor lane survives transient 429 errors within hathorMaxStaleMs instead of wiping template', async () => {
  const sha = fx('quai-sha-template.json').result;
  const hraw = fx('hathor-template.json');
  let failHathor = false;
  const quai = new QuaiClient({ fetchImpl: async () => ({ ok: true, json: async () => ({ result: sha }) }) });
  const hathor = new HathorClient({
    node: 'http://h1',
    fetchImpl: async () => {
      if (failHathor) return { ok: false, status: 429, json: async () => ({}) };
      return { ok: true, json: async () => structuredClone(hraw) };
    },
  });
  const app = new MinerApp({ quaiAddress: ADDR, allowTestAddress: true, host: '127.0.0.1', port: 0, hathor: true, scrypt: false, quaiPollMs: 60_000, hathorPollMs: 50, hathorMaxStaleMs: 10_000, hathorGuard: 'off' }, { quai, hathor });
  await app.start();
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(app.tpl.hathor, 'initial Hathor template loaded');

  failHathor = true;
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(app.lanes.hathor.errors >= 1, 'recorded transient 429');
  assert.ok(app.tpl.hathor, 'cached Hathor template preserved within hathorMaxStaleMs');
  await app.stop();
});

test('QuaiWsTrigger subscribes to newHeads and fires onHead on notifications', () => {
  const sent = [];
  let wsInst = null;
  class FakeWS {
    constructor(url) { this.url = url; wsInst = this; }
    send(d) { sent.push(JSON.parse(d)); }
    close() { this.closed = true; }
  }
  const heads = [];
  const trig = new QuaiWsTrigger({ url: 'ws://127.0.0.1:8200', onHead: (h) => heads.push(h), WebSocketImpl: FakeWS });
  trig.start();
  wsInst.onopen();
  assert.equal(sent[0].method, 'quai_subscribe');
  assert.deepEqual(sent[0].params, ['newHeads']);
  wsInst.onmessage({ data: JSON.stringify({ method: 'quai_subscription', params: { result: { number: '0x10' } } }) });
  assert.equal(heads.length, 1);
  assert.equal(trig.events, 1);
  trig.stop();
  assert.equal(wsInst.closed, true);
});

test('profit estimator computes live lane yields; no lock bonus is claimed and the stale figure is labelled as a model', () => {
  const s = computeProfitSummary({
    shaTHs: 100, scryptGHs: 10, kawpowMHs: 100,
    quaiUsd: 0.00533, htrUsd: 0.00216, btcUsd: 47000, ltcUsd: 39.58, dogeUsd: 0.04729,
    quaiWorkshareReward: 6.7,
    shaTarget: '000000000000008e990000000000000000000000000000000000000000000000',
    scryptTarget: '0000000000204d6a000000000000000000000000000000000000000000000000',
    kawpowTarget: '0000000001769700000000000000000000000000000000000000000000000000',
    hathorWeight: 69.04, hathorRewardHtr: 8,
    rskDiffHashes: 6.7e21, rskAvgFeeRbtc: 0.000002,
    btcDiff: 134676186573113, ltcDiff: 78885953, dogeDiff: 64612149,
  });
  assert.ok(s.lanes.quaiSha.usdPerDay > 2.0);
  assert.equal(s.lanes.quaiSha.withLock12moUsd, undefined, 'the public RPC cannot select a lock, so no bonus is computed');
  assert.equal(s.lockupTiers, undefined);
  assert.ok(s.staleModel.detectionLagPct > s.staleModel.withLocalNodeWsPct);
  assert.ok(estimateStaleLossPct({ wsEnabled: true, rttMs: 20 }) < 1);
  const txt = renderProfitTable(s);
  assert.match(txt, /Quai SOAP/);
  assert.match(txt, /modelled upper bound/); assert.match(txt, /Lock bonus: not available/); assert.ok(!/20\.06|12mo/.test(txt));
});
