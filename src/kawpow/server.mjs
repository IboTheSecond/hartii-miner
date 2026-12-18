// KawPoW stratum server for GPU miners (kawpowminer, T-Rex, TeamRedMiner, lolMiner, ...). Wire format follows go-quai stratum/server.go:
//   mining.subscribe -> [null, "<1 byte hex>"]   mining.authorize [user, pass]   mining.set_target [targetHex]
//   mining.notify [job_id, header_hash, seed_hash, target, clean, height, bits]
//   mining.submit [worker, job_id, nonce, header_hash, mix_hash]   (nonce 0x + 16 hex, mix 32 bytes hex)
// We cannot recompute the mix (that needs the ~3 GB DAG), so shares are accounted from the claimed mix and only chain-target hits
// are authoritative: those go to the node, which verifies the whole PoW on quai_submitKawpowBlock.
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { finalDigest, digestToBig, diffToTargetHex, targetToDiff, KAWPOW_DIFF1 } from './kawpow.mjs';
import { kawNotifyParams } from './jobs.mjs';
import { nextDifficulty } from '../pool/vardiff.mjs';
import { parseUser, parsePassword } from '../pool/server.mjs';
import { parsePasswordOptions } from '../pool/lmt.mjs';
import { ConnPolicy, normIp, validEnvelope, cleanWorker, stripAnsi } from '../security.mjs';

const HEX = (v, n) => typeof v === 'string' && new RegExp(`^(0x)?[0-9a-fA-F]{${n}}$`).test(v);
const strip = (v) => v.replace(/^0x/i, '');

export class KawServer extends EventEmitter {
  constructor({ host = '0.0.0.0', port = 3335, startDifficulty = 0.05, minDifficulty = 0.001, maxDifficulty = 2 ** 32, vardiffTargetPerMin = 15, vardiffRetargetMs = 30_000, maxJobs = 16, maxSeenPerJob = 16384, staleGraceMs = 4000, now = () => Date.now(), limits = {} } = {}) {
    super();
    this.policy = new ConnPolicy({ now, ...limits });
    Object.assign(this, { host, port, startDifficulty, minDifficulty, maxDifficulty, vardiffTargetPerMin, vardiffRetargetMs, maxJobs, maxSeenPerJob, staleGraceMs, now });
    this.sessions = new Map(); this.jobs = new Map(); this.current = null; this.nextSid = 1; this.server = null;
    this.totals = { accepted: 0, rejected: 0, staleAccepted: 0, reasons: {}, started: Date.now() };
  }
  listen() { return new Promise((res, rej) => { this.server = net.createServer((s) => this.#onConn(s)); this.server.once('error', rej); this.server.listen(this.port, this.host, () => { this.port = this.server.address().port; res(this.port); }); }); }
  close() { for (const s of this.sessions.values()) s.sock.destroy(); return new Promise((r) => (this.server ? this.server.close(() => r()) : r())); }
  get hashesPerDiff() { return 2 ** 32; }

  /** Highest share difficulty that is still no harder than the chain workshare target. */
  diffCap() { return this.current ? Math.min(this.maxDifficulty, Math.max(this.minDifficulty, targetToDiff(this.current.quaiTarget))) : this.maxDifficulty; }

  setJob(job, clean) {
    const t = this.now();
    if (clean) for (const [id, j] of this.jobs) if (id !== job.id) j.expiresAt ??= t + this.staleGraceMs;
    this.jobs.set(job.id, job);
    while (this.jobs.size > this.maxJobs) this.jobs.delete(this.jobs.keys().next().value);
    this.current = job;
    for (const s of this.sessions.values()) if (s.authorized) this.#sendJob(s, clean);
  }

  #onConn(sock) {
    const refusal = this.policy.admit(sock.remoteAddress);
    if (refusal) { this.emit('log', `refused ${normIp(sock.remoteAddress)}: ${refusal}`); return sock.destroy(); }
    const sid = this.nextSid++;
    const s = { sid, sock, en1: this.#freeEn1(), subscribed: false, authorized: false, user: '', address: '', worker: '', fixedDiff: null, lockByte: 0, autoSellFloorBps: 0, diff: this.startDifficulty, prevDiff: null, sentTarget: null,
      accepted: 0, rejected: 0, lastShare: 0, vdStart: this.now(), vdCredit: 0, vdShares: 0, window: [], remote: sock.remoteAddress };
    this.sessions.set(sid, s); sock.setNoDelay(true);
    this.policy.attach(sock, (line) => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (!validEnvelope(m)) return;
      try { this.#handle(s, m); } catch (e) { this.emit('log', `kawpow worker ${s.worker || sid}: ${String(e.message).slice(0, 120)}`); }
    }, { isAuthorized: () => s.authorized });
    sock.on('error', () => {}); sock.on('close', () => { this.policy.release(sock.remoteAddress); this.sessions.delete(sid); this.emit('disconnect', s); });
    this.emit('connect', s);
  }
  #send(s, o) { if (s.sock.destroyed) return; if (s.sock.writableLength > (1 << 20)) { this.emit('log', `dropped ${s.worker || s.sid}: not reading its socket`); return s.sock.destroy(); } s.sock.write(JSON.stringify(o) + '\n'); }
  /** One unused extranonce byte per live session: two GPU rigs with the same byte would search the same nonces and every share of one would be a duplicate. */
  #freeEn1() { const used = new Set([...this.sessions.values()].map((x) => x.en1)); const start = randomBytes(1)[0]; for (let i = 0; i < 256; i++) { const h = ((start + i) & 255).toString(16).padStart(2, '0'); if (!used.has(h)) return h; } return randomBytes(1).toString('hex'); }
  #reply(s, id, result, error = null) { this.#send(s, { id, result, error }); }

  #handle(s, m) {
    switch (m.method) {
      case 'mining.subscribe': s.subscribed = true; return this.#reply(s, m.id, [null, s.en1]);
      case 'mining.extranonce.subscribe': return this.#reply(s, m.id, true);
      case 'mining.authorize': {
        const { address, worker } = parseUser(m.params?.[0]); s.user = stripAnsi(String(m.params?.[0] ?? '')).slice(0, 128); s.address = stripAnsi(address).slice(0, 64); s.worker = cleanWorker(stripAnsi(worker));
        const { diff: d, lockByte, autoSellFloorBps } = parsePasswordOptions(m.params?.[1]);
        s.lockByte = lockByte; s.autoSellFloorBps = autoSellFloorBps;
        if (d) { s.fixedDiff = Math.min(this.maxDifficulty, Math.max(1e-6, d)); s.diff = s.fixedDiff; }
        s.authorized = true; this.#reply(s, m.id, true); this.emit('authorize', s);
        if (this.current) this.#sendJob(s, true); return;
      }
      case 'mining.suggest_difficulty': { const d = Number(m.params?.[0]); if (!s.fixedDiff && Number.isFinite(d) && d > 0) s.diff = Math.min(this.maxDifficulty, Math.max(this.minDifficulty, d)); return this.#reply(s, m.id, true); }
      case 'eth_submitHashrate': {
        const raw = m.params?.[0];
        if (typeof raw === 'string' && /^0x[0-9a-fA-F]{1,16}$/.test(raw)) {
          const hr = Number(BigInt(raw));
          if (Number.isFinite(hr) && hr >= 0) s.reportedHashrate = hr;
        }
        return this.#reply(s, m.id, true);
      }
      case 'mining.submit': return this.#submit(s, m);
      default: if (m.id != null) this.#reply(s, m.id, null, [20, `Unknown method ${String(m.method).slice(0, 40)}`]);
    }
  }

  #sendTarget(s) {
    const hex = diffToTargetHex(s.diff);
    if (s.sentTarget !== hex) { if (s.sentTarget) s.prevDiff = s.sentDiff; s.sentTarget = hex; s.sentDiff = s.diff; this.#send(s, { id: null, method: 'mining.set_target', params: [hex] }); }
    return hex;
  }
  #sendJob(s, clean) { const job = this.current; if (!job) return; const target = this.#sendTarget(s); this.#send(s, { id: null, method: 'mining.notify', params: kawNotifyParams(job, target, clean) }); }

  #reject(s, id, code, text) {
    s.rejected++; this.totals.rejected++; this.totals.reasons[text] = (this.totals.reasons[text] || 0) + 1;
    this.#reply(s, id, false, [code, text, null]); this.emit('share', { session: s, accepted: false, reason: text });
  }

  #submit(s, m) {
    if (!s.authorized) return this.#reply(s, m.id, false, [24, 'Unauthorized worker', null]);
    const [, jobId, nonceHex, , mixHex] = m.params || [];
    const job = this.jobs.get(jobId);
    if (!job || (job.expiresAt && this.now() > job.expiresAt)) return this.#reject(s, m.id, 21, 'Job not found (stale)');
    if (typeof nonceHex !== 'string' || !/^(0x)?[0-9a-fA-F]{1,16}$/.test(nonceHex) || !HEX(mixHex, 64)) return this.#reject(s, m.id, 20, 'malformed submit');
    let n = strip(nonceHex).toLowerCase();
    if (n.length < 16) n = (n.length === 16 - s.en1.length ? s.en1 + n : n.padStart(16, '0')); // miners that submit only the part after the extranonce
    const nonce = BigInt('0x' + n), mix = Buffer.from(strip(mixHex), 'hex');
    // Case-normalized nonce dedup + bounded FIFO memory cap (prevents duplicate bypass and RAM exhaustion)
    if (job.seen.has(n)) return this.#reject(s, m.id, 22, 'Duplicate share');
    job.seen.add(n);
    while (job.seen.size > this.maxSeenPerJob) job.seen.delete(job.seen.values().next().value);
    const digest = finalDigest(job.headerHash, nonce, mix), value = digestToBig(digest);
    const chainHit = value <= job.quaiTarget;
    if (chainHit) this.emit('candidate', { session: s, job, nonce, mix, value });
    const cur = (KAWPOW_DIFF1 << 20n) / BigInt(Math.max(1, Math.round(s.diff * 2 ** 20))), prev = s.prevDiff ? (KAWPOW_DIFF1 << 20n) / BigInt(Math.max(1, Math.round(s.prevDiff * 2 ** 20))) : 0n;
    if (!chainHit && value > cur && value > prev) return this.#reject(s, m.id, 23, 'Low difficulty share');
    const credited = value <= cur ? s.diff : (value <= prev ? s.prevDiff : s.diff);
    s.accepted++; this.totals.accepted++; if (job.expiresAt) this.totals.staleAccepted++; s.lastShare = this.now();
    s.window.push([s.lastShare, credited]); if (s.window.length > 400) s.window.shift(); s.vdCredit += credited; s.vdShares++;
    this.#reply(s, m.id, true); this.emit('share', { session: s, accepted: true, diff: credited });
    this.vardiff(s);
  }

  vardiff(s) {
    if (s.fixedDiff) return;
    const el = this.now() - s.vdStart;
    if (s.vdShares < 3 && el < this.vardiffRetargetMs) return;
    const nd = nextDifficulty({ diff: s.diff, credited: s.vdCredit, elapsedMs: el, targetPerMin: this.vardiffTargetPerMin, min: this.minDifficulty, max: this.maxDifficulty, cap: this.diffCap() });
    s.vdStart = this.now(); s.vdShares = 0; s.vdCredit = 0;
    if (nd) { s.diff = nd; this.#sendTarget(s); this.emit('log', `kawpow vardiff ${s.worker}: ${+nd.toPrecision(4)}`); }
  }

  hashrate(s, now = this.now(), windowMs = 300_000) {
    const w = s.window.filter(([t]) => now - t < windowMs); if (w.length < 2) return 0;
    return w.reduce((a, [, d]) => a + d * this.hashesPerDiff, 0) / (Math.max(30_000, now - w[0][0]) / 1000);
  }
}
