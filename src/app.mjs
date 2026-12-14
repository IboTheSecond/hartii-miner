// Wires the template feeds, the stratum servers and the submitters together.
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { sha256d, rev } from './lib/btc.mjs';
import { DEFAULTS, HARTII_HATHOR_ADDRESS, HATHOR_MINER_SHARE_PERCENT } from './constants.mjs';
import { QuaiClient } from './quai/client.mjs';
import { QuaiWsTrigger } from './quai/ws-trigger.mjs';
import { HathorClient, quaiTag } from './hathor/client.mjs';
import { buildAuxPow, serializeBlock } from './hathor/block.mjs';
import { buildJob } from './pool/jobs.mjs';
import { StratumServer } from './pool/server.mjs';
import { HathorGuard } from './guard.mjs';
import { ProofLog, QUAI_STATUS, quaiLinks, hathorLink } from './proofs.mjs';
import { Notifier } from './notify.mjs';
import { KawServer } from './kawpow/server.mjs';
import { checkQuaiAddress, isTestPayee } from './address.mjs';
import { checkHathorAddress } from './hathor/address.mjs';
import { PriceFeed, estimateEarnings, fetchWorkshareReward } from './earnings.mjs';
import { isLoopback, printable, assertSafeEndpoints } from './security.mjs';
import { buildKawJob, kawBlockHex } from './kawpow/jobs.mjs';

const lane = () => ({ templates: 0, lastTemplateAt: 0, height: null, hits: 0, submitted: 0, accepted: 0, rejected: 0, errors: 0, last: 'nothing submitted yet', target: null });

export class MinerApp extends EventEmitter {
  /**
   * cfg: quaiAddress (required), quaiRpc, hathorNode, hathor (bool), scrypt (bool), port, scryptPort, host, startDifficulty,
   *      quaiPollMs, hathorPollMs, goal (number|null), dryRun (bool, never submits), hathorAddress (override, default Hartii's)
   */
  constructor(cfg, { quai, hathor } = {}) {
    super();
    this.cfg = { ...DEFAULTS, hathorAddress: HARTII_HATHOR_ADDRESS, goal: null, dryRun: false, ...cfg };
    // hathorPayout: 'hartii' (default) = pooled to Hartii's address, the miner earns 10% in QUAI; 'own' = rewards go to the miner's own Hathor address, no 10% payout.
    // In 'hartii' mode any hathorAddress in the config is ignored on purpose (the on-chain address must be Hartii's, or nobody can pay the 10%).
    this.cfg.hathorPayout = this.cfg.hathorPayout === 'own' ? 'own' : 'hartii';
    if (this.cfg.hathorPayout === 'own') {
      const h = checkHathorAddress(cfg.hathorAddress);
      if (!h.ok) throw new Error(`hathorPayout "own" needs a valid hathorAddress: ${h.reason}`);
    } else this.cfg.hathorAddress = HARTII_HATHOR_ADDRESS;
    if (!this.cfg.quaiAddress) throw new Error('quaiAddress is required');
    if (!cfg.skipAddressCheck) { const a = checkQuaiAddress(this.cfg.quaiAddress); if (!a.ok) throw new Error(`quaiAddress ${this.cfg.quaiAddress}: ${a.reason}${a.suggestion ? `. Use ${a.suggestion}` : ''}`); }
    // Hartii's public test address is for offline self-tests only: a real run that pays it would hand the miner's Quai income to Hartii.
    if (isTestPayee(this.cfg.quaiAddress) && !this.cfg.dryRun && !this.cfg.allowTestAddress) throw new Error(`quaiAddress ${this.cfg.quaiAddress} is Hartii's public test address: every Quai reward would go to Hartii, not to you. Set your own address (config.json or --quai)`);
    if (!quai) assertSafeEndpoints(this.cfg.quaiRpc, 'quaiRpc');
    if (!hathor) assertSafeEndpoints(this.cfg.hathorNode, 'hathorNode');
    if (this.cfg.quaiWs) assertSafeEndpoints(this.cfg.quaiWs, 'quaiWs', { ws: true });
    const limits = { allow: this.cfg.allow ?? [], ...(this.cfg.limits || {}) };
    this.tag = quaiTag(this.cfg.quaiAddress);
    this.quai = quai || new QuaiClient({ rpc: this.cfg.quaiRpc });
    this.hathorClient = hathor || new HathorClient({ node: this.cfg.hathorNode });
    this.sha = new StratumServer({ algo: 'sha256', host: this.cfg.host, port: this.cfg.port, en1Size: this.cfg.hathor ? 2 : 4, startDifficulty: this.cfg.startDifficulty, staleGraceMs: this.cfg.staleGraceMs, limits });
    this.scrypt = this.cfg.scrypt ? new StratumServer({ algo: 'scrypt', host: this.cfg.host, port: this.cfg.scryptPort, en1Size: 4, startDifficulty: Math.max(0.001, this.cfg.startDifficulty / 65536), limits }) : null;
    this.kaw = this.cfg.kawpow ? new KawServer({ host: this.cfg.host, port: this.cfg.port === 0 ? 0 : this.cfg.kawpowPort, startDifficulty: this.cfg.kawpowStartDifficulty, staleGraceMs: this.cfg.staleGraceMs, limits }) : null;
    this.lanes = { quai: lane(), quaiScrypt: lane(), quaiKawpow: lane(), hathor: lane() };
    this.tpl = { sha: null, scrypt: null, kawpow: null, hathor: null }; this.jobSeq = 0; this.logs = []; this.timers = []; this.stopped = false; this.started = Date.now();
    this.hathorKey = ''; this.hathorAt = 0;
    this.proofs = new ProofLog(this.cfg.proofsFile ?? null);
    this.notifier = new Notifier({ command: this.cfg.notify?.command ?? null, minGapMs: this.cfg.notifyMinGapMs ?? 60_000, onError: (e) => this.log(`notify.command failed: ${e.message}`) });
    this.guard = new HathorGuard({ file: this.cfg.guardFile ?? null, mode: this.cfg.hathorGuard ?? 'ab', proveAfter: this.cfg.guardProveAfter ?? 3, onEvent: (e) => this.#guardEvent(e) });
    this.wsTrigger = null; this.pollKaw = null;
    // public prices are read only when asked for (cfg.prices, on in the CLI); tests and offline runs make no price request
    this.prices = this.cfg.prices ? new PriceFeed({ fetchImpl: this.cfg.priceFetch }) : null; this.workshareReward = null;
    if (this.kaw) {
      this.kaw.on('candidate', (c) => this.#quaiSubmit(c, 'kawpow', kawBlockHex(c.job, c.nonce, c.mix)).then(() => this.#checkGoal()));
      this.kaw.on('log', (m) => this.log(m));
      this.kaw.on('authorize', (s) => { this.log(`GPU worker connected: ${s.worker} (${s.remote}) on kawpow`); this.pollKaw?.(); });
    }
    for (const [srv, name] of [[this.sha, 'sha'], [this.scrypt, 'scrypt']]) {
      if (!srv) continue;
      srv.on('candidate', (c) => this.#candidate(c, name === 'sha' ? 'sha' : 'scrypt'));
      srv.on('log', (m) => this.log(m));
      srv.on('authorize', (s) => this.log(`worker connected: ${s.worker} (${s.remote}) on ${name}`));
    }
  }

  log(m) { const line = `${new Date().toISOString().slice(11, 19)} ${printable(m)}`; this.logs.push(line); if (this.logs.length > 12) this.logs.shift(); this.emit('log', line); }

  async start() {
    if (!isLoopback(this.cfg.host) && !(this.cfg.allow || []).length) this.log(`WARNING: pool listens on ${this.cfg.host} with no allowlist: any computer that can reach this machine may connect. Use --allow 192.168.1.0/24 (your LAN) or --host 127.0.0.1.`);
    await this.sha.listen(); if (this.scrypt) await this.scrypt.listen(); if (this.kaw) await this.kaw.listen();
    this.log(`stratum SHA-256 on ${this.cfg.host}:${this.sha.port}${this.scrypt ? `, Scrypt on :${this.scrypt.port}` : ''}${this.kaw ? `, KawPoW (GPU, Quai only, no merge coin) on :${this.kaw.port}` : ''}`);
    const loop = (fn, ms) => { let busy = false; const run = async () => { if (busy || this.stopped) return; busy = true; try { await fn(); } catch (e) { this.log(`poll error: ${e.message}`); } busy = false; }; run(); this.timers.push(setInterval(run, ms)); return run; };
    const pollSha = loop(() => this.#pollQuai('sha'), this.cfg.quaiPollMs);
    const pollScrypt = this.scrypt ? loop(() => this.#pollQuai('scrypt'), this.cfg.quaiPollMs) : null;
    if (this.cfg.hathor) loop(() => this.#pollHathor(), this.cfg.hathorPollMs);
    if (this.prices) loop(async () => { this.workshareReward = (await fetchWorkshareReward(this.quai)) ?? this.workshareReward; this.prices.peek(); }, 10 * 60_000);
    // KawPoW templates are fetched only while a GPU miner is connected (no idle load on the public RPC)
    if (this.kaw) this.pollKaw = loop(() => (this.kaw.sessions.size ? this.#pollKaw() : Promise.resolve()), this.cfg.quaiPollMs);
    if (this.cfg.quaiWs) {
      this.wsTrigger = new QuaiWsTrigger({ url: this.cfg.quaiWs, onHead: () => { pollSha(); pollScrypt?.(); }, onLog: (m) => this.log(m) });
      this.wsTrigger.start();
    }
  }

  async stop() { this.stopped = true; this.wsTrigger?.stop(); this.notifier.close(); this.timers.forEach(clearInterval); await this.sha.close(); if (this.scrypt) await this.scrypt.close(); if (this.kaw) await this.kaw.close(); this.emit('stopped'); }

  async #pollQuai(kind) {
    const l = kind === 'sha' ? this.lanes.quai : this.lanes.quaiScrypt;
    let t;
    try { t = await this.quai.getTemplate(kind, this.cfg.quaiAddress); } catch (e) { l.errors++; throw e; }
    l.templates++; l.lastTemplateAt = Date.now(); l.height = t.height; l.target = t.target;
    const old = this.tpl[kind]; this.tpl[kind] = t;
    if (old && old.quairoot === t.quairoot && old.previousblockhash === t.previousblockhash && old.coinb1 === t.coinb1) return;
    // Owner rule: clean jobs only when the donor prevhash changes. A new Quai block alone refreshes non-clean (go-quai keeps work for
    // WorkSharesInclusionDepth = 3 blocks, params/protocol_params.go), so the miner keeps its partial work. cleanOnQuaiRoot: true restores the old behaviour.
    const clean = !old || old.previousblockhash !== t.previousblockhash || (!!this.cfg.cleanOnQuaiRoot && old.quairoot !== t.quairoot);
    this.#publish(kind, clean);
  }

  async #pollKaw() {
    const l = this.lanes.quaiKawpow; let t;
    try { t = await this.quai.getTemplate('kawpow', this.cfg.quaiAddress); } catch (e) { l.errors++; throw e; }
    l.templates++; l.lastTemplateAt = Date.now(); l.height = t.height; l.target = t.target;
    const old = this.tpl.kawpow; this.tpl.kawpow = t;
    if (old && old.quairoot === t.quairoot && old.previousblockhash === t.previousblockhash && old.coinb1 === t.coinb1) return;
    const clean = !old || old.previousblockhash !== t.previousblockhash || (!!this.cfg.cleanOnQuaiRoot && old.quairoot !== t.quairoot);
    let job; try { job = buildKawJob({ id: (++this.jobSeq).toString(16).padStart(8, '0'), quai: t }); } catch (e) { l.errors++; this.log(`KawPoW: ${e.message}`); return; }
    job.quaiEndpoint = t.endpoint ?? null; this.kaw.setJob(job, clean);
  }

  async #pollHathor() {
    const l = this.lanes.hathor;
    let t;
    try { t = await this.hathorClient.getTemplate({ address: this.cfg.hathorAddress, tag: this.tag }); } catch (e) {
      l.errors++;
      const maxStale = this.cfg.hathorMaxStaleMs ?? 25_000;
      if (this.tpl.hathor && Date.now() - this.hathorAt > maxStale) this.tpl.hathor = null;
      throw e;
    }
    l.templates++; l.lastTemplateAt = Date.now(); l.height = t.height;
    const key = t.parents.map((p) => p.toString('hex')).join('');
    const stale = Date.now() - this.hathorAt > 20_000;
    this.tpl.hathor = t;
    if (key === this.hathorKey && !stale) return;
    this.hathorKey = key; this.hathorAt = Date.now();
    this.#publish('sha', false);
  }

  #publish(kind, clean) {
    const quai = this.tpl[kind]; if (!quai) return;
    const srv = kind === 'sha' ? this.sha : this.scrypt;
    const hathorOn = kind === 'sha' && this.cfg.hathor;
    const seq = ++this.jobSeq;
    const job = buildJob({ id: seq.toString(16).padStart(8, '0'), quai, hathor: hathorOn ? this.tpl.hathor : null, hathorEnabled: hathorOn, commit: hathorOn && this.tpl.hathor ? this.guard.armForJob() : true });
    if (hathorOn && !job.hathorActive && this.#lastSkip !== job.hathorSkipReason) { this.#lastSkip = job.hathorSkipReason; this.log(`Hathor lane off for this job: ${job.hathorSkipReason}`); }
    job.quaiEndpoint = quai.endpoint ?? null; job.hathorEndpoint = job.hathorActive ? this.tpl.hathor.endpoint ?? null : null;
    srv.setJob(job, clean);
  }
  #lastSkip = null;

  #guardEvent(e) {
    if (e.type === 'tripped') {
      const msg = `NO-LEAK GUARD TRIPPED: Hathor lane DISABLED to protect Quai income. ${e.reason}. Re-enable only with "hartii-miner guard reset".`;
      this.log(msg); this.proofs.append({ kind: 'guard-tripped', reason: e.reason, commit: e.commit, control: e.control });
      this.notifier.push({ title: 'Hartii Miner: Hathor lane DISABLED', body: msg, tag: 'warning', urgent: true });
      if (this.tpl.sha) this.#publish('sha', false);
    } else this.log(`no-leak guard: ${e.from} -> ${e.to} (commitment submits accepted ${e.commit.accepted}, refused for structure ${e.commit.structure}; control accepted ${e.control.accepted})`);
  }

  #candidate(c, kind) {
    const { job } = c;
    const work = [];
    if (c.quaiHit) work.push(this.#quaiSubmit(c, kind, QuaiClient.blockHex(c.header, c.coinbase)));
    if (c.hathorHit && job.hathor) work.push(this.#hathorSubmit(c));
    return Promise.allSettled(work).then(() => this.#checkGoal());
  }

  async #quaiSubmit({ job, session }, kind, hex) {
    const key = { sha: 'quai', scrypt: 'quaiScrypt', kawpow: 'quaiKawpow' }[kind]; const l = this.lanes[key]; l.hits++;
    if (this.cfg.dryRun) { l.last = `dry run: share met the Quai target (height ${job.height}), not submitted`; this.log(`Quai ${kind} target hit -> ${l.last}`); return; }
    const commit = kind === 'sha' && !!job.hathorActive;
    l.submitted++;
    try {
      const res = await this.quai.submit(kind, hex, job.quaiEndpoint);
      l.accepted++;
      const status = res?.status == null ? null : Number(res.status);
      const sname = QUAI_STATUS[status] ?? 'unknown';
      l.last = res?.duplicate ? 'node already had this submission (our first attempt got through, only its answer was lost); payment is not confirmed by this client' : `node accepted the submission (status ${sname}, hash ${res?.hash ?? '?'}); payment is not confirmed by this client`;
      const links = quaiLinks({ hash: res?.hash, address: this.cfg.quaiAddress });
      this.proofs.append({ kind: status === 2 ? 'quai-block' : 'quai-workshare', lane: kind, outcome: 'accepted', hash: res?.hash ?? null, number: res?.number ?? null, status, statusName: sname, hathorCommitment: commit, height: job.quaiHeight ?? job.height, worker: session?.worker ?? null, address: this.cfg.quaiAddress, links });
      this.notifier.push({ title: `Quai ${kind} ${status === 2 ? 'BLOCK' : 'workshare'} accepted`, body: `height ${job.quaiHeight ?? job.height} status ${sname} (node accepted; payment not confirmed)\n${links.join('\n')}`, tag: status === 2 ? 'tada,tada' : 'tada' });
      if (kind === 'sha') this.guard.record({ commit, accepted: true });
    } catch (e) {
      l.rejected++; l.last = `node rejected: ${e.message}`;
      const r = kind === 'sha' ? this.guard.record({ commit, accepted: false, error: e.message }) : { class: null };
      this.proofs.append({ kind: 'quai-rejected', lane: kind, outcome: 'rejected', error: String(e.message).slice(0, 300), reasonClass: r.class, hathorCommitment: commit, height: job.quaiHeight ?? job.height, worker: session?.worker ?? null });
    }
    this.log(`Quai ${kind} target hit -> ${l.last}`);
  }

  async #hathorSubmit({ job, header, coinbase }) {
    const l = this.lanes.hathor; l.hits++;
    if (this.cfg.dryRun) { l.last = 'dry run: share met the Hathor target, not submitted'; this.log(`Hathor target hit -> ${l.last}`); return; }
    l.submitted++;
    try {
      const aux = buildAuxPow({ header, coinbase, baseHash: job.hathor.baseHash, merklePathDisplay: job.branchDisplay });
      const ok = await this.hathorClient.submit(serializeBlock(job.hathor.tpl, aux), job.hathorEndpoint);
      const hash = rev(sha256d(header)).toString('hex');
      if (ok) {
        l.accepted++; l.last = 'fullnode accepted the merged-mined block';
        this.proofs.append({ kind: 'hathor-block', lane: 'hathor', outcome: 'accepted', hash, links: [hathorLink(hash)], height: job.hathor.tpl.height ?? null });
        this.notifier.push({ title: 'Hathor block accepted', body: hathorLink(hash), tag: 'tada,tada', urgent: true });
      } else { l.rejected++; l.last = 'fullnode returned false (stale or invalid)'; this.proofs.append({ kind: 'hathor-rejected', lane: 'hathor', outcome: 'rejected', hash }); }
    } catch (e) { l.rejected++; l.last = `fullnode error: ${e.message}`; }
    this.log(`Hathor target hit -> ${l.last}`);
  }

  accepted() { return Object.values(this.lanes).reduce((a, l) => a + l.accepted, 0); }
  #checkGoal() { if (this.cfg.goal && this.accepted() >= this.cfg.goal) { this.log(`goal reached: ${this.accepted()} network submissions accepted`); this.emit('goal'); } }

  /** Snapshot for the console table and the status file. */
  snapshot(now = Date.now()) {
    const workers = [];
    for (const [srv, algo] of [[this.sha, 'SHA-256'], [this.scrypt, 'Scrypt'], [this.kaw, 'KawPoW']]) {
      if (!srv) continue;
      for (const s of srv.sessions.values()) if (s.authorized) workers.push({ algo, worker: s.worker, remote: s.remote, diff: s.diff, hashrate: srv.hashrate(s, now), accepted: s.accepted, rejected: s.rejected, lastShare: s.lastShare });
    }
    const shaRate = workers.filter((w) => w.algo === 'SHA-256').reduce((a, w) => a + w.hashrate, 0);
    const scRate = workers.filter((w) => w.algo === 'Scrypt').reduce((a, w) => a + w.hashrate, 0);
    const kawRate = workers.filter((w) => w.algo === 'KawPoW').reduce((a, w) => a + w.hashrate, 0);
    const day = 86400;
    const ht = this.tpl.hathor, quaiT = this.lanes.quai.target;
    const est = {
      hathorBlocksPerDay: ht ? shaRate * day / 2 ** ht.weight : null,
      hathorHtrPerDay: ht ? shaRate * day / 2 ** ht.weight * Number(ht.outputs.reduce((a, o) => a + o.value, 0n)) / 100 : null,
      quaiTargetHitsPerDay: quaiT ? shaRate * day * Number(BigInt('0x' + quaiT) * 1_000_000n / (1n << 256n)) / 1e6 : null,
    };
    const snap = { at: now, uptimeSec: Math.round((now - this.started) / 1000), quaiAddress: this.cfg.quaiAddress, hathorAddress: this.cfg.hathor ? this.cfg.hathorAddress : null,
      ports: { sha: this.sha.port, scrypt: this.scrypt?.port ?? null, kawpow: this.kaw?.port ?? null }, workers, shaHashrate: shaRate, scryptHashrate: scRate, kawpowHashrate: kawRate,
      shares: { accepted: this.sha.totals.accepted + (this.scrypt?.totals.accepted ?? 0) + (this.kaw?.totals.accepted ?? 0), rejected: this.sha.totals.rejected + (this.scrypt?.totals.rejected ?? 0) + (this.kaw?.totals.rejected ?? 0), staleAccepted: this.sha.totals.staleAccepted + (this.scrypt?.totals.staleAccepted ?? 0) + (this.kaw?.totals.staleAccepted ?? 0), reasons: { ...this.sha.totals.reasons } },
      lanes: this.lanes, hathorJob: this.sha.current ? { active: this.sha.current.hathorActive, skip: this.sha.current.hathorSkipReason } : null, est, guard: this.guard.toJSON(), goal: this.cfg.goal, networkAccepted: this.accepted(), logs: this.logs.slice(-6) };
    const px = this.prices?.peek() ?? null;
    snap.hathorPayout = this.cfg.hathorPayout;
    snap.earnings = estimateEarnings(snap, { quaiEur: px?.quaiEur ?? null, htrEur: px?.htrEur ?? null, workshareReward: this.workshareReward, hathorSharePct: this.cfg.hathorPayout === 'own' ? 100 : HATHOR_MINER_SHARE_PERCENT });
    return snap;
  }
}
