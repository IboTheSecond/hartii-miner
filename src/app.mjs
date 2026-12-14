// Wires the template feeds, the stratum servers and the submitters together.
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { sha256d, rev } from './lib/btc.mjs';
import { DEFAULTS, HARTII_HATHOR_ADDRESS } from './constants.mjs';
import { QuaiClient } from './quai/client.mjs';
import { HathorClient, quaiTag } from './hathor/client.mjs';
import { buildAuxPow, serializeBlock } from './hathor/block.mjs';
import { buildJob } from './pool/jobs.mjs';
import { StratumServer } from './pool/server.mjs';

const lane = () => ({ templates: 0, lastTemplateAt: 0, height: null, hits: 0, submitted: 0, accepted: 0, rejected: 0, errors: 0, last: 'nothing submitted yet', target: null });

export class MinerApp extends EventEmitter {
  /**
   * cfg: quaiAddress (required), quaiRpc, hathorNode, hathor (bool), scrypt (bool), port, scryptPort, host, startDifficulty,
   *      quaiPollMs, hathorPollMs, goal (number|null), dryRun (bool, never submits), hathorAddress (override, default Hartii's)
   */
  constructor(cfg, { quai, hathor } = {}) {
    super();
    this.cfg = { ...DEFAULTS, hathorAddress: HARTII_HATHOR_ADDRESS, goal: null, dryRun: false, ...cfg };
    if (!this.cfg.quaiAddress) throw new Error('quaiAddress is required');
    this.tag = quaiTag(this.cfg.quaiAddress);
    this.quai = quai || new QuaiClient({ rpc: this.cfg.quaiRpc });
    this.hathorClient = hathor || new HathorClient({ node: this.cfg.hathorNode });
    this.sha = new StratumServer({ algo: 'sha256', host: this.cfg.host, port: this.cfg.port, en1Size: this.cfg.hathor ? 2 : 4, startDifficulty: this.cfg.startDifficulty });
    this.scrypt = this.cfg.scrypt ? new StratumServer({ algo: 'scrypt', host: this.cfg.host, port: this.cfg.scryptPort, en1Size: 4, startDifficulty: Math.max(0.001, this.cfg.startDifficulty / 65536) }) : null;
    this.lanes = { quai: lane(), quaiScrypt: lane(), hathor: lane() };
    this.tpl = { sha: null, scrypt: null, hathor: null }; this.jobSeq = 0; this.logs = []; this.timers = []; this.stopped = false; this.started = Date.now();
    this.hathorKey = ''; this.hathorAt = 0;
    for (const [srv, name] of [[this.sha, 'sha'], [this.scrypt, 'scrypt']]) {
      if (!srv) continue;
      srv.on('candidate', (c) => this.#candidate(c, name === 'sha' ? 'sha' : 'scrypt'));
      srv.on('log', (m) => this.log(m));
      srv.on('authorize', (s) => this.log(`worker connected: ${s.worker} (${s.remote}) on ${name}`));
    }
  }

  log(m) { const line = `${new Date().toISOString().slice(11, 19)} ${m}`; this.logs.push(line); if (this.logs.length > 12) this.logs.shift(); this.emit('log', line); }

  async start() {
    await this.sha.listen(); if (this.scrypt) await this.scrypt.listen();
    this.log(`stratum SHA-256 on ${this.cfg.host}:${this.sha.port}${this.scrypt ? `, Scrypt on :${this.scrypt.port}` : ''}`);
    const loop = (fn, ms) => { let busy = false; const run = async () => { if (busy || this.stopped) return; busy = true; try { await fn(); } catch (e) { this.log(`poll error: ${e.message}`); } busy = false; }; run(); this.timers.push(setInterval(run, ms)); };
    loop(() => this.#pollQuai('sha'), this.cfg.quaiPollMs);
    if (this.scrypt) loop(() => this.#pollQuai('scrypt'), this.cfg.quaiPollMs);
    if (this.cfg.hathor) loop(() => this.#pollHathor(), this.cfg.hathorPollMs);
  }

  async stop() { this.stopped = true; this.timers.forEach(clearInterval); await this.sha.close(); if (this.scrypt) await this.scrypt.close(); this.emit('stopped'); }

  async #pollQuai(kind) {
    const l = kind === 'sha' ? this.lanes.quai : this.lanes.quaiScrypt;
    let t;
    try { t = await this.quai.getTemplate(kind, this.cfg.quaiAddress); } catch (e) { l.errors++; throw e; }
    l.templates++; l.lastTemplateAt = Date.now(); l.height = t.height; l.target = t.target;
    const old = this.tpl[kind]; this.tpl[kind] = t;
    if (old && old.quairoot === t.quairoot && old.previousblockhash === t.previousblockhash && old.coinb1 === t.coinb1) return;
    this.#publish(kind, !old || old.previousblockhash !== t.previousblockhash);
  }

  async #pollHathor() {
    const l = this.lanes.hathor;
    let t;
    try { t = await this.hathorClient.getTemplate({ address: this.cfg.hathorAddress, tag: this.tag }); } catch (e) { l.errors++; this.tpl.hathor = null; throw e; }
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
    const job = buildJob({ id: (++this.jobSeq).toString(16).padStart(8, '0'), quai, hathor: hathorOn ? this.tpl.hathor : null, hathorEnabled: hathorOn });
    if (hathorOn && !job.hathorActive && this.#lastSkip !== job.hathorSkipReason) { this.#lastSkip = job.hathorSkipReason; this.log(`Hathor lane off for this job: ${job.hathorSkipReason}`); }
    srv.setJob(job, clean);
  }
  #lastSkip = null;

  async #candidate(c, kind) {
    const { job, header, coinbase } = c;
    if (c.quaiHit) {
      const l = kind === 'sha' ? this.lanes.quai : this.lanes.quaiScrypt; l.hits++;
      const hex = QuaiClient.blockHex(header, coinbase);
      if (this.cfg.dryRun) l.last = `dry run: share met the Quai target (height ${job.height}), not submitted`;
      else {
        l.submitted++;
        try {
          const res = await this.quai.submit(kind, hex);
          l.accepted++; l.last = `node accepted the submission (status ${res?.status ?? '?'}, hash ${res?.hash ?? '?'}); payment is not confirmed by this client`;
          this.#notify(`Quai ${kind} submit accepted`, `height ${job.quaiHeight ?? job.height}${res?.hash ? ` https://quaiscan.io/block/${res.hash}` : ''} (node accepted; payment not confirmed)`);
        } catch (e) { l.rejected++; l.last = `node rejected: ${e.message}`; }
      }
      this.log(`Quai ${kind} target hit -> ${this.lanes[kind === 'sha' ? 'quai' : 'quaiScrypt'].last}`);
      this.#checkGoal();
    }
    if (c.hathorHit && job.hathor) {
      const l = this.lanes.hathor; l.hits++;
      if (this.cfg.dryRun) l.last = 'dry run: share met the Hathor target, not submitted';
      else {
        l.submitted++;
        try {
          const aux = buildAuxPow({ header, coinbase, baseHash: job.hathor.baseHash, merklePathDisplay: job.branchDisplay });
          const ok = await this.hathorClient.submit(serializeBlock(job.hathor.tpl, aux));
          if (ok) { l.accepted++; l.last = 'fullnode accepted the merged-mined block'; this.#notify('Hathor block accepted', `https://explorer.hathor.network/transaction/${rev(sha256d(header)).toString('hex')}`); } else { l.rejected++; l.last = 'fullnode returned false (stale or invalid)'; }
        } catch (e) { l.rejected++; l.last = `fullnode error: ${e.message}`; }
      }
      this.log(`Hathor target hit -> ${this.lanes.hathor.last}`);
      this.#checkGoal();
    }
  }

  /** Optional owner notification (config notify.command = ["node", "/path/notify.mjs"]); called with title, body, tag. No shell, no secrets. */
  #notify(title, body) {
    let cmd = this.cfg.notify?.command; if (!cmd) return;
    if (typeof cmd === 'string') cmd = cmd.split(' ');
    try { spawn(cmd[0], [...cmd.slice(1), title, body, 'tada'], { stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref(); } catch { /* notification is best effort */ }
  }

  accepted() { return Object.values(this.lanes).reduce((a, l) => a + l.accepted, 0); }
  #checkGoal() { if (this.cfg.goal && this.accepted() >= this.cfg.goal) { this.log(`goal reached: ${this.accepted()} network submissions accepted`); this.emit('goal'); } }

  /** Snapshot for the console table and the status file. */
  snapshot(now = Date.now()) {
    const workers = [];
    for (const [srv, algo] of [[this.sha, 'SHA-256'], [this.scrypt, 'Scrypt']]) {
      if (!srv) continue;
      for (const s of srv.sessions.values()) if (s.authorized) workers.push({ algo, worker: s.worker, remote: s.remote, diff: s.diff, hashrate: srv.hashrate(s, now), accepted: s.accepted, rejected: s.rejected, lastShare: s.lastShare });
    }
    const shaRate = workers.filter((w) => w.algo === 'SHA-256').reduce((a, w) => a + w.hashrate, 0);
    const scRate = workers.filter((w) => w.algo === 'Scrypt').reduce((a, w) => a + w.hashrate, 0);
    const day = 86400;
    const ht = this.tpl.hathor, quaiT = this.lanes.quai.target;
    const est = {
      hathorBlocksPerDay: ht ? shaRate * day / 2 ** ht.weight : null,
      hathorHtrPerDay: ht ? shaRate * day / 2 ** ht.weight * Number(ht.outputs.reduce((a, o) => a + o.value, 0n)) / 100 : null,
      quaiTargetHitsPerDay: quaiT ? shaRate * day * Number(BigInt('0x' + quaiT) * 1_000_000n / (1n << 256n)) / 1e6 : null,
    };
    return { at: now, uptimeSec: Math.round((now - this.started) / 1000), quaiAddress: this.cfg.quaiAddress, hathorAddress: this.cfg.hathor ? this.cfg.hathorAddress : null,
      ports: { sha: this.sha.port, scrypt: this.scrypt?.port ?? null }, workers, shaHashrate: shaRate, scryptHashrate: scRate,
      shares: { accepted: this.sha.totals.accepted + (this.scrypt?.totals.accepted ?? 0), rejected: this.sha.totals.rejected + (this.scrypt?.totals.rejected ?? 0), reasons: { ...this.sha.totals.reasons } },
      lanes: this.lanes, hathorJob: this.sha.current ? { active: this.sha.current.hathorActive, skip: this.sha.current.hathorSkipReason } : null, est, goal: this.cfg.goal, networkAccepted: this.accepted(), logs: this.logs.slice(-6) };
  }
}
