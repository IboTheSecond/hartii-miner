// Wires the template feeds, the stratum servers and the submitters together.
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { sha256d, rev } from './lib/btc.mjs';
import { DEFAULTS, HARTII_HATHOR_ADDRESS, HATHOR_MINER_SHARE_PERCENT, POOL_FEE_PERCENT, VERSION } from './constants.mjs';
import { homeDir } from './config.mjs';
import { PoolAccounting, hashesPerWorkshare } from './pool/accounting.mjs';
import { StatusServer } from './status-server.mjs';
import { timeFactor } from './quai/rewards.mjs';
import { toChecksum } from './address.mjs';
import { QuaiClient } from './quai/client.mjs';
import { QuaiWsTrigger } from './quai/ws-trigger.mjs';
import { HathorClient, quaiTag } from './hathor/client.mjs';
import { buildAuxPow, serializeBlock } from './hathor/block.mjs';
import { buildJob } from './pool/jobs.mjs';
import { StratumServer } from './pool/server.mjs';
import { LmtTrancheBook } from './pool/lmt.mjs';
import { HathorGuard } from './guard.mjs';
import { ProofLog, QUAI_STATUS, quaiLinks, hathorLink } from './proofs.mjs';
import { Notifier } from './notify.mjs';
import { KawServer } from './kawpow/server.mjs';
import { checkQuaiAddress, isTestPayee } from './address.mjs';
import { checkHathorAddress } from './hathor/address.mjs';
import { PriceFeed, estimateEarnings, fetchWorkshareReward } from './earnings.mjs';
import { isLoopback, printable, assertSafeEndpoints } from './security.mjs';
import { buildKawJob, kawBlockHex } from './kawpow/jobs.mjs';
import { HashGatePassServer, DEFAULT_HASHGATE_PORT } from './hashgate-pass.mjs';

const lane = () => ({ templates: 0, lastTemplateAt: 0, height: null, hits: 0, submitted: 0, accepted: 0, rejected: 0, errors: 0, last: 'nothing submitted yet', target: null });

export class MinerApp extends EventEmitter {
  /**
   * cfg: quaiAddress (required), quaiRpc, hathorNode, hathor (bool), scrypt (bool), port, scryptPort, host, startDifficulty,
   *      quaiPollMs, hathorPollMs, goal (number|null), dryRun (bool, never submits), hathorAddress (override, default Hartii's)
   */
  constructor(cfg, { quai, hathor } = {}) {
    super();
    this.cfg = { ...DEFAULTS, hathorAddress: HARTII_HATHOR_ADDRESS, goal: null, dryRun: false, ...cfg };
    if (this.cfg.mode !== 'solo' && this.cfg.mode !== 'pool') throw new Error(`mode must be "solo" or "pool", got "${this.cfg.mode}"`);
    this.mode = this.cfg.mode; const pool = this.mode === 'pool';
    if (pool) {
      // The template coinbase is the pool wallet: every reward lands there and the operator pays miners from the round ledger. Reusing quaiAddress for it
      // means every existing check below (checksum, test-address guard, Hathor tag) applies to the pool wallet unchanged.
      if (!cfg.poolAddress) throw new Error('poolAddress is required in pool mode (the wallet every reward lands in)');
      this.cfg.quaiAddress = cfg.poolAddress;
      if (cfg.hathor !== true) this.cfg.hathor = false; // the Hathor lane pays Hartii and its 10% terms are per own machine: off in pool mode unless set explicitly
      this.cfg.kawpow = false; // GPU shares cannot be verified without the DAG (see README, "Run a pool"): a pool would pay for claimed work, so the lane is solo-only
    }
    // hathorPayout: 'own' = rewards go to the miner's own Hathor address; 'hartii' = pooled to Hartii's address, the miner earns 10% in QUAI.
    // Only validate hathorAddress when the Hathor lane is actually enabled (hathor is OFF by default).
    this.cfg.hathorPayout = this.cfg.hathorPayout === 'own' ? 'own' : 'hartii';
    if (this.cfg.hathorPayout === 'own') {
      if (this.cfg.hathor) {
        const h = checkHathorAddress(cfg.hathorAddress);
        if (!h.ok) throw new Error(`hathorPayout "own" needs a valid hathorAddress: ${h.reason}`);
      }
    } else this.cfg.hathorAddress = HARTII_HATHOR_ADDRESS;
    if (!this.cfg.quaiAddress) throw new Error('quaiAddress is required');
    if (!cfg.skipAddressCheck) { const a = checkQuaiAddress(this.cfg.quaiAddress); if (!a.ok) throw new Error(`quaiAddress ${this.cfg.quaiAddress}: ${a.reason}${a.suggestion ? `. Use ${a.suggestion}` : ''}`); }
    // Hartii's public test address is for offline self-tests only: a real run that pays it would hand the miner's Quai income to Hartii.
    if (isTestPayee(this.cfg.quaiAddress) && !this.cfg.dryRun && !this.cfg.allowTestAddress) throw new Error(`quaiAddress ${this.cfg.quaiAddress} is Hartii's public test address: every Quai reward would go to Hartii, not to you. Set your own address (config.json or --quai)`);
    if (!quai) assertSafeEndpoints(this.cfg.quaiRpc, 'quaiRpc');
    if (!hathor) assertSafeEndpoints(this.cfg.hathorNode, 'hathorNode');
    if (this.cfg.quaiWs) assertSafeEndpoints(this.cfg.quaiWs, 'quaiWs', { ws: true });
    const limits = { allow: this.cfg.allow ?? [], ...(pool ? { maxPerIp: 16 } : {}), ...(this.cfg.limits || {}) };
    this.cleanJobsOn = this.cfg.cleanJobsOn ?? (pool ? 'height' : this.cfg.cleanOnQuaiRoot ? 'quairoot' : 'donor'); this.lastPub = {}; this.lastPubTpl = {}; this.inFlightSubmits = new Set();
    if (!['donor', 'quairoot', 'height'].includes(this.cleanJobsOn)) throw new Error('cleanJobsOn must be "donor", "quairoot" or "height"');
    // pool-only server hooks: payable usernames, difficulty cap, old-job guard, ban on repeated invalid shares
    const poolOpts = pool ? { staleGraceMs: this.cfg.staleGraceMs ?? 10_000, maxHeightLag: this.cfg.maxJobHeightLag, capFixedDiff: true, banInvalid: this.cfg.banInvalidShares ?? 100,
      validateWorker: (user) => this.#validateMiner(user) } : {};
    this.tag = quaiTag(this.cfg.quaiAddress);
    this.quai = quai || new QuaiClient({ rpc: this.cfg.quaiRpc });
    this.hathorClient = hathor || new HathorClient({ node: this.cfg.hathorNode });
    this.sha = new StratumServer({ algo: 'sha256', host: this.cfg.host, port: this.cfg.port, en1Size: this.cfg.hathor ? 2 : 4, startDifficulty: this.cfg.startDifficulty, staleGraceMs: this.cfg.staleGraceMs, limits, minDifficulty: this.cfg.minShareDifficulty, ...poolOpts });
    this.scrypt = this.cfg.scrypt ? new StratumServer({ algo: 'scrypt', host: this.cfg.host, port: this.cfg.scryptPort, en1Size: 4, startDifficulty: this.cfg.scryptStartDifficulty ?? DEFAULTS.scryptStartDifficulty, limits, minDifficulty: this.cfg.scryptMinDifficulty ?? this.cfg.minShareDifficulty ?? DEFAULTS.scryptMinDifficulty, ...poolOpts }) : null;
    this.pool = pool ? new PoolAccounting({ dir: this.cfg.dataDir ?? homeDir(), feePercent: this.cfg.poolFeePercent ?? POOL_FEE_PERCENT, windowWorkshares: this.cfg.pplnsWindowWorkshares, poolAddress: this.cfg.quaiAddress, ledgerOpts: this.cfg.ledgerOpts }) : null;
    const sp = this.cfg.statusPort === undefined ? (pool ? 3380 : null) : this.cfg.statusPort;
    this.status = sp != null && sp !== false ? new StatusServer({ host: this.cfg.statusHost, port: sp, getSnapshot: () => this.snapshot(), version: VERSION }) : null;
    this.hashgatePass = this.cfg.hashgatePass
      ? new HashGatePassServer({
        host: '127.0.0.1',
        port: this.cfg.hashgatePort ?? DEFAULT_HASHGATE_PORT,
        pairingToken: this.cfg.hashgateToken,
        allowedOrigins: this.cfg.hashgateOrigins || [],
        stateFile: this.cfg.hashgatePassFile ?? null,
        ...(typeof this.cfg.hashgatePass === 'object' ? this.cfg.hashgatePass : {}),
      })
      : null;
    this.kaw = this.cfg.kawpow ? new KawServer({ host: this.cfg.host, port: this.cfg.port === 0 ? 0 : this.cfg.kawpowPort, startDifficulty: this.cfg.kawpowStartDifficulty, staleGraceMs: this.cfg.staleGraceMs, limits }) : null;
    this.lanes = { quai: lane(), quaiScrypt: lane(), quaiKawpow: lane(), hathor: lane() };
    this.tpl = { sha: null, scrypt: null, kawpow: null, hathor: null }; this.jobSeq = 0; this.logs = []; this.timers = []; this.stopped = false; this.started = Date.now();
    this.hathorKey = ''; this.hathorAt = 0;
    this.proofs = new ProofLog(this.cfg.proofsFile ?? null);
    this.notifier = new Notifier({ command: this.cfg.notify?.command ?? null, minGapMs: this.cfg.notifyMinGapMs ?? 60_000, onError: (e) => this.log(`notify.command failed: ${e.message}`) });
    this.guard = new HathorGuard({ file: this.cfg.guardFile ?? null, mode: this.cfg.hathorGuard ?? 'ab', proveAfter: this.cfg.guardProveAfter ?? 3, onEvent: (e) => this.#guardEvent(e) });
    this.lmt = new LmtTrancheBook({ deskAddress: this.cfg.unlockDesk ?? null, epochBlocks: this.cfg.epochBlocks ?? 50000, appliedLockByte: this.cfg.nodeLockByte ?? 0 });
    this.wsTrigger = null; this.pollKaw = null;
    // public prices are read only when asked for (cfg.prices, on in the CLI); tests and offline runs make no price request
    this.prices = this.cfg.prices ? new PriceFeed({ fetchImpl: this.cfg.priceFetch }) : null; this.workshareReward = null;
    if (this.kaw) {
      this.kaw.on('candidate', (c) => this.#quaiSubmit(c, 'kawpow', kawBlockHex(c.job, c.nonce, c.mix)).then(() => this.#checkGoal()));
      this.kaw.on('log', (m) => this.log(m));
      this.kaw.on('authorize', (s) => { this.log(`GPU worker connected: ${s.worker} (${s.remote}) on kawpow${s.lockByte ? ` [LMT lock=${s.lockByte}]` : ''}`); this.pollKaw?.(); });
    }
    for (const [srv, name] of [[this.sha, 'sha'], [this.scrypt, 'scrypt']]) {
      if (!srv) continue;
      srv.on('candidate', (c) => this.#candidate(c, name === 'sha' ? 'sha' : 'scrypt'));
      srv.on('share', (ev) => {
        if (ev.accepted && ev.session?.lockByte > 0) {
          this.lmt.recordWork({
            miner: ev.session.address || this.cfg.quaiAddress,
            lockByte: ev.session.lockByte,
            autoSellFloorBps: ev.session.autoSellFloorBps,
            height: ev.height ?? this.lanes[name === 'sha' ? 'quai' : 'quaiScrypt'].height ?? 0,
            diff: ev.diff,
          });
        }
      });
      srv.on('log', (m) => this.log(m));
      srv.on('authorize', (s) => this.log(`worker connected: ${s.worker} (${s.remote}) on ${name}${s.lockByte ? ` [LMT lock=${s.lockByte}]` : ''}`));
      srv.on('share', (e) => this.#poolShare(e, name, srv));
    }
  }

  /** Pool mode username check: <Quai address>.<worker>. Lowercase/uppercase hex is accepted and respelled with the checksum; a mixed-case address with a wrong checksum is refused (a typo would pay a stranger). */
  #validateMiner(user) {
    const u = String(user ?? '').slice(0, 128), i = u.indexOf('.');
    const raw = i < 0 ? u : u.slice(0, i), worker = i < 0 ? 'default' : u.slice(i + 1) || 'default';
    const shape = checkQuaiAddress(raw.toLowerCase());
    if (!shape.ok && !shape.suggestion) return { ok: false, reason: shape.reason };
    const address = shape.suggestion ?? shape.address, body = raw.slice(2);
    if (body !== body.toLowerCase() && body !== body.toUpperCase() && toChecksum(raw) !== raw) return { ok: false, reason: 'mixed-case address with a wrong checksum (typo?)' };
    return { ok: true, address, worker };
  }

  /** Pool mode: every accepted pool share goes to the share ledger, weighted in workshare equivalents. */
  #poolShare(e, lane, srv) {
    const addr = e.address || e.session?.address;
    const worker = e.worker || e.session?.worker;
    if (!this.pool || !addr) return;
    if (!e.accepted) { if (e.reason !== 'Job not found (stale)') this.pool.recordReject(addr); return; }
    e.job.hpw ??= hashesPerWorkshare(e.job.quaiTarget);
    this.pool.recordShare({ lane, address: addr, worker, diff: e.diff, weight: e.diff * srv.hashesPerDiff / e.job.hpw, jobId: e.job.id });
  }

  log(m) { const line = `${new Date().toISOString().slice(11, 19)} ${printable(m)}`; this.logs.push(line); if (this.logs.length > 12) this.logs.shift(); this.emit('log', line); }

  async start() {
    if (!isLoopback(this.cfg.host) && !(this.cfg.allow || []).length) this.log(`WARNING: pool listens on ${this.cfg.host} with no allowlist: any computer that can reach this machine may connect. Use --allow 192.168.1.0/24 (your LAN) or --host 127.0.0.1.`);
    if (this.cfg.unlockDesk && !(Number(this.cfg.nodeLockByte) >= 1 && Number(this.cfg.nodeLockByte) <= 3)) {
      this.log(`WARNING: unlockDesk (${this.cfg.unlockDesk}) is set with nodeLockByte=${this.cfg.nodeLockByte ?? 0}: never run go-quai --node.lockup-contract-address with --node.coinbase-lockup 0 (0% bonus). Use lockByte 1..3.`);
    }
    try {
      await this.sha.listen(); if (this.scrypt) await this.scrypt.listen(); if (this.kaw) await this.kaw.listen();
      if (this.status) { await this.status.listen(); this.log(`status page http://${this.cfg.statusHost}:${this.status.port}/ (read-only)`); }
      if (this.hashgatePass) { await this.hashgatePass.listen(); this.log(`hashgate hardware pass ${this.hashgatePass.url} (loopback only, pairing required)`); }
    } catch (e) {
      await this.stop().catch(() => {});
      throw e;
    }
    if (this.pool) this.log(`POOL MODE: coinbase ${this.cfg.quaiAddress}, PPLNS window ${this.pool.windowWorkshares} workshares, fee ${this.pool.feePercent}%, ledger ${this.pool.dir}; KawPoW lane off (GPU shares cannot be verified)`);
    this.log(`stratum SHA-256 on ${this.cfg.host}:${this.sha.port}${this.scrypt ? `, Scrypt on :${this.scrypt.port}` : ''}${this.kaw ? `, KawPoW (GPU, Quai only, no merge coin) on :${this.kaw.port}` : ''}`);
    const loop = (fn, ms) => {
      let busy = false, again = false;
      const run = async () => {
        if (this.stopped) return;
        if (busy) { again = true; return; }
        busy = true;
        try {
          do {
            again = false;
            try { await fn(); } catch (e) { this.log(`poll error: ${e.message}`); }
          } while (again && !this.stopped);
        } finally {
          busy = false;
        }
      };
      run();
      this.timers.push(setInterval(run, ms));
      return run;
    };
    const pollSha = loop(() => this.#pollQuai('sha'), this.cfg.quaiPollMs);
    const pollScrypt = this.scrypt ? loop(() => this.#pollQuai('scrypt'), this.cfg.quaiPollMs) : null;
    if (this.cfg.hathor) loop(() => this.#pollHathor(), this.cfg.hathorPollMs);
    if (this.prices) loop(async () => { this.workshareReward = (await fetchWorkshareReward(this.quai)) ?? this.workshareReward; this.prices.peek(); }, 10 * 60_000);
    // KawPoW templates are fetched only while a GPU miner is connected (no idle load on the public RPC)
    if (this.kaw) this.pollKaw = loop(() => (this.kaw.sessions.size ? this.#pollKaw() : Promise.resolve()), this.cfg.quaiPollMs);
    if (this.cfg.quaiWs) {
      this.wsTrigger = new QuaiWsTrigger({ url: this.cfg.quaiWs, onHead: () => { pollSha(); pollScrypt?.(); this.pollKaw?.(); }, onLog: (m) => this.log(m) });
      this.wsTrigger.start();
    }
  }

  async stop() {
    this.stopped = true;
    this.wsTrigger?.stop();
    this.timers.forEach(clearInterval);
    await this.sha.close();
    if (this.scrypt) await this.scrypt.close();
    if (this.kaw) await this.kaw.close();
    await this.status?.close();
    await this.hashgatePass?.close();
    if (this.inFlightSubmits.size) await Promise.allSettled([...this.inFlightSubmits]);
    this.notifier.close();
    this.pool?.close();
    this.emit('stopped');
  }

  async #pollQuai(kind) {
    const l = kind === 'sha' ? this.lanes.quai : this.lanes.quaiScrypt;
    let t;
    try { t = await this.quai.getTemplate(kind, this.cfg.quaiAddress); } catch (e) { l.errors++; throw e; }
    l.templates++; l.lastTemplateAt = Date.now(); l.height = t.height; l.target = t.target;
    const old = this.lastPubTpl[kind] ?? this.tpl[kind];
    this.tpl[kind] = t;
    if (old && old.quairoot === t.quairoot && old.previousblockhash === t.previousblockhash && old.coinb1 === t.coinb1) return;
    // Owner rule: clean jobs only when the donor prevhash changes. A new Quai block alone refreshes non-clean (go-quai keeps work for
    // WorkSharesInclusionDepth = 3 blocks, params/protocol_params.go), so the miner keeps its partial work. cleanOnQuaiRoot: true restores the old behaviour.
    if (this.cleanJobsOn === 'height') { // pool default. Measured live: quairoot (the seal hash) changes about once a second inside one Quai block, see docs/pool-research
      const lp = this.lastPub[kind], now = Date.now();
      const heightChanged = !old || old.previousblockhash !== t.previousblockhash || old.quaiheight !== t.quaiheight;
      if (!heightChanged && lp && (t.curtime === lp.curtime || now - lp.at < this.cfg.minJobIntervalMs)) return; // same block: only a new signature time (every ~3 s) is worth a job, never as a flush
      this.lastPub[kind] = { curtime: t.curtime, at: now };
      this.lastPubTpl[kind] = t;
      return this.#publish(kind, heightChanged);
    }
    const clean = !old || old.previousblockhash !== t.previousblockhash || (this.cleanJobsOn === 'quairoot' && old.quairoot !== t.quairoot);
    this.lastPubTpl[kind] = t;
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
    const track = (p) => { this.inFlightSubmits.add(p); p.finally(() => this.inFlightSubmits.delete(p)); return p; };
    const work = [];
    if (c.quaiHit) work.push(track(this.#quaiSubmit(c, kind, QuaiClient.blockHex(c.header, c.coinbase))));
    if (c.hathorHit && job.hathor) work.push(track(this.#hathorSubmit(c)));
    return Promise.allSettled(work).then(() => this.#checkGoal());
  }

  async #quaiSubmit({ job, session, ntime }, kind, hex) {
    const key = { sha: 'quai', scrypt: 'quaiScrypt', kawpow: 'quaiKawpow' }[kind]; const l = this.lanes[key]; l.hits++;
    if (this.cfg.dryRun) { l.last = `dry run: share met the Quai target (height ${job.height}), not submitted`; this.log(`Quai ${kind} target hit -> ${l.last}`); return; }
    const commit = kind === 'sha' && !!job.hathorActive;
    l.submitted++;
    let res;
    try {
      res = await this.quai.submit(kind, hex, job.quaiEndpoint);
    } catch (e) {
      l.rejected++; l.last = `node rejected: ${printable(e.message)}`;
      const r = kind === 'sha' ? this.guard.record({ commit, accepted: false, error: e.message }) : { class: null };
      this.proofs.append({ kind: 'quai-rejected', lane: kind, outcome: 'rejected', error: printable(String(e.message)).slice(0, 300), reasonClass: r.class, hathorCommitment: commit, height: job.quaiHeight ?? job.height, worker: session?.worker ?? null });
      this.log(`Quai ${kind} target hit -> ${l.last}`);
      return;
    }

    // Node accepted! Keep local bookkeeping isolated so a disk error can never falsify a node-accepted workshare as rejected.
    l.accepted++;
    const cleanHash = typeof res?.hash === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(res.hash) ? res.hash : null;
    const rawStatus = res?.status == null ? null : Number(res.status);
    const status = rawStatus === 0 || rawStatus === 1 || rawStatus === 2 ? rawStatus : null;
    const sname = QUAI_STATUS[status] ?? 'unknown';
    l.last = res?.duplicate ? 'node already had this submission (our first attempt got through, only its answer was lost); payment is not confirmed by this client' : `node accepted the submission (status ${sname}, hash ${cleanHash ?? '?'}); payment is not confirmed by this client`;
    try {
      const links = quaiLinks({ hash: cleanHash, address: this.cfg.quaiAddress });
      const tf = job.signatureTime != null && ntime != null ? +timeFactor({ algo: kind === 'scrypt' ? 'scrypt' : 'sha', ntime, signatureTime: job.signatureTime }).toFixed(4) : null;
      const round = this.pool && cleanHash && !res?.duplicate ? this.pool.recordRound({ lane: kind, hash: cleanHash, status, height: job.quaiHeight ?? job.height, endpoint: job.quaiEndpoint }) : null;
      const cleanNumber = typeof res?.number === 'string' && /^0x[0-9a-fA-F]{1,16}$/.test(res.number) ? res.number : (Number.isInteger(res?.number) ? res.number : null);
      this.proofs.append({ kind: status === 2 ? 'quai-block' : 'quai-workshare', lane: kind, outcome: 'accepted', hash: cleanHash, number: cleanNumber, status, statusName: sname, hathorCommitment: commit, height: job.quaiHeight ?? job.height, worker: session?.worker ?? null, lockByte: session?.lockByte ?? 0, address: session?.address || this.cfg.quaiAddress, ntimeAgeSec: tf != null ? ntime - job.signatureTime : null, timeFactor: tf, roundId: round?.id ?? null, links });
      if (session?.lockByte > 0) {
        const baseWei = this.workshareReward ? BigInt(Math.round(this.workshareReward * 1e6)) * 10n ** 12n : 0n;
        this.lmt.recordWork({
          miner: session.address || this.cfg.quaiAddress,
          lockByte: session.lockByte,
          autoSellFloorBps: session.autoSellFloorBps,
          height: job.quaiHeight ?? job.height,
          baseRewardWei: baseWei,
          quaiAccepted: true,
        });
      }
      this.notifier.push({ title: `Quai ${kind} ${status === 2 ? 'BLOCK' : 'workshare'} accepted`, body: `height ${job.quaiHeight ?? job.height} status ${sname} (node accepted; payment not confirmed)\n${links.join('\n')}`, tag: status === 2 ? 'tada,tada' : 'tada' });
      if (kind === 'sha') this.guard.record({ commit, accepted: true });
    } catch (be) {
      this.log(`BOOKKEEPING ERROR for node-accepted ${cleanHash ?? 'workshare'}: ${be.message}`);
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
    const sessionsAll = [];
    for (const [srv, algo] of [[this.sha, 'SHA-256'], [this.scrypt, 'Scrypt'], [this.kaw, 'KawPoW']]) {
      if (!srv) continue;
      for (const s of srv.sessions.values()) if (s.authorized) {
        sessionsAll.push(s);
        workers.push({ algo, worker: s.worker, address: s.address, remote: s.remote, diff: s.diff, lockByte: s.lockByte ?? 0, autoSellFloorBps: s.autoSellFloorBps ?? 0, hashrate: srv.hashrate(s, now), hashrate1m: srv.hashrate(s, now, 60_000), hashrate15m: srv.hashrate(s, now, 900_000),
          accepted: s.accepted, rejected: s.rejected, stale: s.stale ?? 0, invalid: s.invalid ?? 0, bestDiff: s.bestDiff ?? 0, sharesPerMin: s.window.filter(([t]) => now - t < 60_000).length, avgTimeFactor: s.tfN ? +(s.tfSum / s.tfN).toFixed(4) : null, lastShare: s.lastShare });
      }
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
    snap.version = VERSION; snap.mode = this.mode; snap.pool = this.pool?.snapshot() ?? null; snap.rpc = this.quai.up?.health?.() ?? null; snap.submissions = this.proofs.entries.slice(-20);
    snap.lmt = this.lmt.summary(sessionsAll, this.lanes?.quai?.height ?? 0);
    snap.hashgatePass = this.hashgatePass ? this.hashgatePass.publicSummary() : null;
    snap.earnings = estimateEarnings(snap, { quaiEur: px?.quaiEur ?? null, htrEur: px?.htrEur ?? null, workshareReward: this.workshareReward, hathorSharePct: this.cfg.hathorPayout === 'own' ? 100 : HATHOR_MINER_SHARE_PERCENT });
    return snap;
  }
}
