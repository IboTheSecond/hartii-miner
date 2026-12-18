// Local stratum v1 server for SHA-256 ASICs. Conventions follow go-quai stratum/server.go:
// prevhash word-swapped, version/nbits/ntime as %08x, diff 1 = 2^32 hashes, user = address.worker, password d=<diff>.
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { sha256d, scryptHash, buildCoinbase, merkleRoot, buildHeader, hashToBig, diffToTarget } from '../lib/btc.mjs';
import { notifyParams } from './jobs.mjs';
import { ConnPolicy, normIp, validEnvelope, cleanWorker, isLoopback, stripAnsi } from '../security.mjs';
import { timeFactor } from '../quai/rewards.mjs';
import { parsePasswordOptions } from './lmt.mjs';

export const ERR = {
  OTHER: [20, 'Other/Unknown'], STALE: [21, 'Job not found (stale)'], DUP: [22, 'Duplicate share'],
  LOW: [23, 'Low difficulty share'], UNAUTH: [24, 'Unauthorized worker'], NOSUB: [25, 'Not subscribed'],
};
const VERSION_MASK = 0x1fffe000; // BIP320 (SHA-256 only; go-quai signs the full Scrypt version)
export const MAX_SEEN_PER_JOB = 200_000;   // duplicate-detection memory per job; a legitimate miner submits a few shares a minute
export const MAX_WRITE_BACKLOG = 1 << 20;
export const MIN_FIXED_DIFF = 1e-6;             // below the vardiff floor only for solo loopback unit tests; pool mode and Scrypt enforce minDifficulty
export const MAX_WORKERS_PER_SESSION = 64;

export function parsePassword(pw) {
  const m = /(?:^|[,;\s])d=([0-9.]+(?:e-?\d+)?)/i.exec(typeof pw === 'string' ? pw.slice(0, 128) : '');
  const d = m ? Number(m[1]) : NaN;
  return Number.isFinite(d) && d > 0 ? d : null;
}
export function parseUser(u0) {
  const u = typeof u0 === 'string' ? u0.slice(0, 128) : '';
  const i = u.indexOf('.');
  return i < 0 ? { address: u, worker: 'default' } : { address: u.slice(0, i), worker: u.slice(i + 1) || 'default' };
}

/** Pure share check: rebuild the header the way the miner did and hash it. Does not touch session state. */
export function checkShare(job, { en1, en2, ntime, nonce, versionBits }, versionMask = 0, algo = 'sha256') {
  const cb = buildCoinbase(job.coinb1, en1, en2, job.coinb2);
  const root = merkleRoot(cb, job.branchBufs || job.branchNatural);
  const version = versionMask && versionBits != null ? ((job.version & ~versionMask) | (versionBits & versionMask)) >>> 0 : job.version;
  const header = buildHeader({ version, prevhashStratum: job.prevhashStratum, merkleRoot: root, ntime, nbits: job.nbits, nonce });
  const digest = algo === 'scrypt' ? scryptHash(header) : sha256d(header);
  return { coinbase: cb, header, digest, hashBig: hashToBig(digest), version };
}

export class StratumServer extends EventEmitter {
  constructor({ algo = 'sha256', host = '0.0.0.0', port = 3333, en1Size = 2, startDifficulty = algo === 'scrypt' ? 32768 : 1024, minDifficulty = null, maxDifficulty = 4294967296,
    vardiffTargetPerMin = 15, vardiffRetargetMs = 20_000, maxJobs = 24, staleGraceMs = 3000, ntimeSlackSec = 30, now = () => Date.now(), limits = {},
    // pool hooks (all off by default: solo behaves exactly as before)
    validateWorker = null, capFixedDiff = false, maxHeightLag = Infinity, banInvalid = 0, banWindowMs = 60_000, banMs = 600_000 } = {}) {
    super();
    this.policy = new ConnPolicy({ now, ...limits });
    const defaultMin = algo === 'scrypt' ? 16 : 0.001;
    const explicitMinDiff = minDifficulty != null && Number.isFinite(Number(minDifficulty)) && Number(minDifficulty) > 0;
    const effMin = explicitMinDiff ? Math.max(1e-12, Number(minDifficulty)) : defaultMin;
    Object.assign(this, { algo, diff1Bits: algo === 'scrypt' ? 240 : 224, hashesPerDiff: algo === 'scrypt' ? 2 ** 16 : 2 ** 32, host, port, en1Size, startDifficulty, minDifficulty: effMin, explicitMinDiff, maxDifficulty, vardiffTargetPerMin, vardiffRetargetMs, maxJobs, staleGraceMs, ntimeSlackSec, now, validateWorker, capFixedDiff, maxHeightLag, banInvalid, banWindowMs, banMs });
    this.ipInvalid = new Map(); this.bans = new Map();
    this.startDifficulty = Math.min(maxDifficulty, Math.max(MIN_FIXED_DIFF, Number(startDifficulty) || effMin)); // a config value of 0 or NaN must not mean 'accept everything'
    this.sessions = new Map(); this.jobs = new Map(); this.current = null;
    this.nextSid = 1; this.server = null;
    this.totals = { accepted: 0, rejected: 0, staleAccepted: 0, reasons: {}, started: Date.now() };
    this.sweeper = null;
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server = net.createServer((sock) => this.#onConn(sock));
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => { this.port = this.server.address().port; this.sweeper = setInterval(() => this.#sweep(), 10_000); this.sweeper.unref?.(); resolve(this.port); });
    });
  }
  close() { clearInterval(this.sweeper); for (const s of this.sessions.values()) s.sock.destroy(); return new Promise((r) => (this.server ? this.server.close(() => r()) : r())); }

  /** Install a new job and push it to every authorized worker. clean = miners must drop older work. */
  setJob(job, clean = true) {
    const t = this.now();
    if (clean) { // old jobs stay submittable for a short grace so in-flight shares are not thrown away as stale
      for (const [id, j] of this.jobs) if (id !== job.id) { if (!this.staleGraceMs) this.jobs.delete(id); else j.expiresAt ??= t + this.staleGraceMs; }
    }
    for (const [id, j] of this.jobs) if (j.expiresAt && j.expiresAt < t - 60_000) this.jobs.delete(id);
    job.branchBufs ??= (job.branchNatural || []).map((b) => (Buffer.isBuffer(b) ? b : Buffer.from(b, 'hex')));
    this.jobs.set(job.id, job);
    while (this.jobs.size > this.maxJobs) this.jobs.delete(this.jobs.keys().next().value);
    this.current = job;
    for (const s of this.sessions.values()) if (s.authorized) this.#sendJob(s, clean);
  }

  /** Highest share difficulty that is still no harder than the chain's own workshare target: every target hit must also be a counted share. */
  diffCap() {
    const t = this.current?.quaiTarget;
    if (!t || t <= 0n) return this.maxDifficulty;
    const d = Number((1n << BigInt(this.diff1Bits + 20)) / t) / 2 ** 20;
    return Math.min(this.maxDifficulty, Math.max(this.minDifficulty, d));
  }

  isBanned(ip) { const k = normIp(ip), until = this.bans.get(k); if (!until) return false; if (until <= this.now()) { this.bans.delete(k); return false; } return true; }
  #noteInvalid(ip) {
    if (!this.banInvalid || !ip) return;
    const k = normIp(ip), t = this.now(), a = (this.ipInvalid.get(k) || []).filter((x) => t - x < this.banWindowMs); a.push(t); this.ipInvalid.set(k, a);
    if (a.length >= this.banInvalid) { this.bans.set(k, t + this.banMs); this.ipInvalid.delete(k); this.emit('log', `banned ${k} for ${Math.round(this.banMs / 60000)} min: ${a.length} invalid shares in ${Math.round(this.banWindowMs / 1000)} s`); for (const s of this.sessions.values()) if (normIp(s.remote) === k) s.sock.destroy(); }
  }

  #onConn(sock) {
    if (this.isBanned(sock.remoteAddress)) return sock.destroy();
    const refusal = this.policy.admit(sock.remoteAddress);
    if (refusal) { this.emit('log', `refused ${normIp(sock.remoteAddress)}: ${refusal}`); return sock.destroy(); }
    const sid = this.nextSid++;
    const en1 = (sid & ((2 ** (8 * this.en1Size)) - 1)).toString(16).padStart(this.en1Size * 2, '0');
    const s = { sid, sock, en1, subscribed: false, authorized: false, user: null, address: '', worker: '', fixedDiff: null,
      lockByte: 0, autoSellFloorBps: 0, workers: new Map(),
      diff: this.startDifficulty, prevDiff: null, versionMask: 0, accepted: 0, rejected: 0, lastShare: 0, since: Date.now(),
      window: [], vdStart: Date.now(), vdShares: 0, vdCredit: 0, remote: sock.remoteAddress, stale: 0, invalid: 0, bestDiff: 0, tfSum: 0, tfN: 0 };
    this.sessions.set(sid, s);
    sock.setNoDelay(true); sock.setKeepAlive(true, 15_000);
    this.policy.attach(sock, (line) => {
      let msg; try { msg = JSON.parse(line); } catch { return; }
      if (!validEnvelope(msg)) return;
      try { this.#handle(s, msg); } catch (e) { this.emit('log', `worker ${s.worker || sid}: ${String(e.message).slice(0, 120)}`); }
    }, { isAuthorized: () => s.authorized });
    sock.on('error', () => {});
    sock.on('close', () => { this.policy.release(sock.remoteAddress); this.sessions.delete(sid); this.emit('disconnect', s); });
    this.emit('connect', s);
  }

  #send(s, obj) {
    if (s.sock.destroyed) return;
    if (s.sock.writableLength > MAX_WRITE_BACKLOG) { this.emit('log', `dropped ${s.worker || s.sid}: not reading its socket`); return s.sock.destroy(); } // a client that never reads must not grow our memory without bound
    s.sock.write(JSON.stringify(obj) + '\n');
  }
  #reply(s, id, result, error = null) { this.#send(s, { id, result, error }); }

  #handle(s, m) {
    switch (m.method) {
      case 'mining.configure': {
        const exts = m.params?.[0] || [], opts = m.params?.[1] || {}, res = {};
        if (exts.includes('version-rolling')) {
          if (this.algo === 'scrypt') {
            // go-quai signs the full Scrypt AuxTemplate version (only SHA_BTC/SHA_BCH mask to 0xE0000000): rolled Scrypt shares fail VerifySignature.
            s.versionMask = 0;
            res['version-rolling'] = false;
          } else {
            const asked = parseInt(opts['version-rolling.mask'] || 'ffffffff', 16) >>> 0;
            s.versionMask = (asked & VERSION_MASK) >>> 0;
            res['version-rolling'] = true; res['version-rolling.mask'] = s.versionMask.toString(16).padStart(8, '0');
          }
        }
        for (const e of exts) if (e !== 'version-rolling') res[e] = false;
        return this.#reply(s, m.id, res);
      }
      case 'mining.subscribe':
        s.subscribed = true;
        return this.#reply(s, m.id, [[['mining.set_difficulty', String(s.sid)], ['mining.notify', String(s.sid)]], s.en1, this.current?.en2Size ?? 4]);
      case 'mining.extranonce.subscribe': return this.#reply(s, m.id, true);
      case 'mining.suggest_difficulty': {
        const d = Number(m.params?.[0]);
        if (!s.fixedDiff && Number.isFinite(d) && d > 0) s.diff = Math.min(this.diffCap(), Math.max(this.minDifficulty, d));
        return this.#reply(s, m.id, true);
      }
      case 'mining.authorize': {
        if (!s.subscribed) return this.#reply(s, m.id, false, ERR.NOSUB);
        const rawUser = String(m.params?.[0] ?? '').slice(0, 128);
        const { address, worker } = parseUser(rawUser);
        let authAddr, authWorker;
        if (this.validateWorker) { // pool mode: the username must carry a payable Quai address
          const v = this.validateWorker(m.params?.[0]);
          if (!v?.ok) { this.#noteInvalid(s.remote); this.emit('log', `authorize refused (${normIp(s.remote)}): ${String(v?.reason || 'invalid worker').slice(0, 120)}`); return this.#reply(s, m.id, false, [24, `Unauthorized worker: ${v?.reason || 'invalid worker'}`, null]); }
          authAddr = v.address; authWorker = cleanWorker(v.worker || worker);
        } else { authAddr = stripAnsi(address).slice(0, 64); authWorker = cleanWorker(stripAnsi(worker)); }
        const { diff: d, lockByte, autoSellFloorBps } = parsePasswordOptions(m.params?.[1]);
        const entry = { user: rawUser, address: authAddr, worker: authWorker, lockByte, autoSellFloorBps };
        const wKey = rawUser.toLowerCase();
        if (!s.workers.has(wKey) && s.workers.size >= MAX_WORKERS_PER_SESSION) s.workers.delete(s.workers.keys().next().value);
        s.workers.set(wKey, entry);
        // Keep primary session fields on first authorize (or single-worker re-authorize) for status display, while per-share credit uses #resolveWorker
        if (!s.authorized || s.workers.size === 1 || s.user?.toLowerCase() === wKey) {
          s.user = rawUser; s.address = authAddr; s.worker = authWorker;
          s.lockByte = lockByte; s.autoSellFloorBps = autoSellFloorBps;
        }
        const floor = (this.capFixedDiff || this.validateWorker || this.explicitMinDiff || this.algo === 'scrypt' || !isLoopback(normIp(s.remote)))
          ? this.minDifficulty
          : MIN_FIXED_DIFF;
        if (d) {
          let dd = Math.min(this.maxDifficulty, Math.max(floor, d));
          if (this.capFixedDiff) dd = Math.min(dd, Math.max(floor, this.diffCap()));
          s.fixedDiff = dd; s.diff = dd;
        } // d=1e308 or d=1e-300 from a miner must not break the share maths or bypass the pool difficulty floor
        s.authorized = true;
        this.#reply(s, m.id, true);
        this.emit('authorize', s);
        if (this.current) this.#sendJob(s, true);
        return;
      }
      case 'mining.submit': return this.#submit(s, m);
      default: if (m.id != null) this.#reply(s, m.id, null, [20, `Unknown method ${m.method}`]);
    }
  }

  #sendJob(s, clean) {
    const job = this.current; if (!job) return;
    if (s.sentDiff !== s.diff) { s.prevDiff = s.sentDiff ?? null; s.sentDiff = s.diff; this.#send(s, { id: null, method: 'mining.set_difficulty', params: [s.diff] }); }
    this.#send(s, { id: null, method: 'mining.notify', params: notifyParams(job, clean) });
  }

  #reject(s, id, err, why) {
    s.rejected++; this.totals.rejected++;
    if (err === ERR.STALE) s.stale++; else { s.invalid++; this.#noteInvalid(s.remote); }
    this.totals.reasons[err[1]] = (this.totals.reasons[err[1]] || 0) + 1;
    this.#reply(s, id, false, [err[0], err[1] + (why ? `: ${why}` : ''), null]);
    this.emit('share', { session: s, accepted: false, reason: err[1] });
  }

  #resolveWorker(s, rawParam) {
    const u = typeof rawParam === 'string' ? rawParam.slice(0, 128) : '';
    const ul = u.toLowerCase();
    if (ul && s.workers.has(ul)) return s.workers.get(ul);
    if (ul) {
      const matches = [];
      for (const e of s.workers.values()) {
        const canonical = `${e.address.toLowerCase()}.${e.worker.toLowerCase()}`;
        if (ul === canonical || (!ul.includes('.') && (ul === e.worker.toLowerCase() || ul === e.address.toLowerCase()))) matches.push(e);
      }
      if (matches.length === 1) return matches[0];
    }
    // Single-worker connection sending a short bare worker alias (no '.' and not an address): fall back to the sole authorized worker
    if (s.workers.size === 1 && !ul.includes('.') && !ul.startsWith('0x') && (ul || !this.validateWorker)) {
      return s.workers.values().next().value;
    }
    return null;
  }

  #submit(s, m) {
    if (!s.authorized) return this.#reply(s, m.id, false, ERR.UNAUTH);
    const [submitUser, jobId, en2, ntimeHex, nonceHex, vbHex] = m.params || [];
    const who = this.#resolveWorker(s, submitUser);
    if (!who) return this.#reject(s, m.id, ERR.UNAUTH);
    const whoSession = (who.address === s.address && who.worker === s.worker && who.lockByte === s.lockByte && who.autoSellFloorBps === s.autoSellFloorBps)
      ? s
      : { ...s, user: who.user, address: who.address, worker: who.worker, lockByte: who.lockByte, autoSellFloorBps: who.autoSellFloorBps };
    const job = this.jobs.get(jobId);
    if (!job) return this.#reject(s, m.id, ERR.STALE);
    const nowMs = this.now();
    const wasStale = job.expiresAt != null;
    if (wasStale && job.expiresAt < nowMs) return this.#reject(s, m.id, ERR.STALE);
    // go-quai only includes a workshare whose parent is within 3 Quai blocks of the tip (headerchain.go WorkShareDistance): older work can never pay.
    if (this.current?.quaiHeight != null && job.quaiHeight != null && this.current.quaiHeight - job.quaiHeight > this.maxHeightLag) return this.#reject(s, m.id, ERR.STALE);
    const hexOk = (v, n) => typeof v === 'string' && v.length === n && /^[0-9a-fA-F]+$/.test(v);
    if (!hexOk(en2, job.en2Size * 2) || !hexOk(ntimeHex, 8) || !hexOk(nonceHex, 8)) return this.#reject(s, m.id, ERR.OTHER, 'malformed submit');
    const ntime = parseInt(ntimeHex, 16), nonce = parseInt(nonceHex, 16);
    if (ntime < job.mintime || ntime > Math.max(job.ntime, Math.floor(this.now() / 1000)) + this.ntimeSlackSec) return this.#reject(s, m.id, ERR.OTHER, 'ntime out of range');
    // only the negotiated mask bits can change the header: normalise them so bits outside the mask cannot turn one share into many "different" ones
    const effMask = this.algo === 'scrypt' ? 0 : s.versionMask;
    const versionBits = effMask && vbHex != null && hexOk(vbHex, 8) ? (parseInt(vbHex, 16) & effMask) >>> 0 : null;
    const key = `${s.en1}:${en2.toLowerCase()}:${ntime}:${nonce}:${versionBits}`;
    if (job.seen.has(key)) return this.#reject(s, m.id, ERR.DUP);
    if (job.seen.size >= MAX_SEEN_PER_JOB) return this.#reject(s, m.id, ERR.OTHER, 'too many shares for this job');
    job.seen.add(key);

    const r = checkShare(job, { en1: s.en1, en2: en2.toLowerCase(), ntime, nonce, versionBits }, effMask, this.algo);
    // Network-level candidates are forwarded whatever the worker difficulty is: a genuine hash is a genuine hash.
    const quaiHit = r.hashBig < job.quaiTarget; // go-quai headerchain.go UncleWorkShareClassification and slice.go ReceiveWorkShare: powHash < 2^256 / difficulty (strict) on SHA and Scrypt
    const hathorHit = !!job.hathor && r.hashBig < job.hathor.target;
    if (quaiHit || hathorHit) this.emit('candidate', { session: whoSession, address: who.address, worker: who.worker, job, ...r, quaiHit, hathorHit, en1: s.en1, en2: en2.toLowerCase(), ntime, nonce });

    const okTarget = diffToTarget(s.diff, this.diff1Bits), prevTarget = s.prevDiff ? diffToTarget(s.prevDiff, this.diff1Bits) : 0n;
    if (r.hashBig > okTarget && r.hashBig > prevTarget) return this.#reject(s, m.id, ERR.LOW);
    const credited = r.hashBig <= okTarget ? s.diff : s.prevDiff;
    s.accepted++; this.totals.accepted++; if (wasStale) { this.totals.staleAccepted++; s.stale++; } s.lastShare = this.now();
    const got = Number((1n << BigInt(this.diff1Bits + 20)) / (r.hashBig || 1n)) / 2 ** 20; if (got > s.bestDiff) s.bestDiff = got;
    if (job.signatureTime != null) { s.tfSum += timeFactor({ algo: this.algo === 'scrypt' ? 'scrypt' : 'sha', ntime, signatureTime: job.signatureTime }); s.tfN++; } // what the node's age discount pays for this share
    s.window.push([this.now(), credited]); s.vdCredit += credited; if (s.window.length > 400) s.window.shift();
    this.#reply(s, m.id, true);
    this.emit('share', { session: whoSession, address: who.address, worker: who.worker, accepted: true, diff: credited, job, algo: this.algo, stale: wasStale, height: job.quaiHeight ?? job.height });
    this.vardiff(s);
  }

  /**
   * Hashrate-based retarget: estimate the worker's hashrate from the difficulty it actually delivered, then set the difficulty
   * that yields vardiffTargetPerMin shares per minute (about 15: low enough to keep an ASIC's link quiet, high enough to measure).
   * First look after 3 shares or 20 s, so a 300 TH/s rig converges in a few steps instead of minutes; each step moves at most 16x.
   */
  vardiff(s) {
    if (s.fixedDiff) return;
    s.vdShares++;
    const el = this.now() - s.vdStart;
    if (s.vdShares < 3 && el < this.vardiffRetargetMs) return;
    if (el < 1000 && !(s.vdShares >= 32 && el >= 100)) return; // ignore tiny reconnect bursts, but self-correct sustained >32-share bursts inside 1s before hitting rate limits
    this.#retarget(s, el);
  }
  #retarget(s, el) {
    const perMin = (s.vdCredit / (el / 60000));          // credited difficulty per minute
    s.vdStart = this.now(); s.vdShares = 0; s.vdCredit = 0;
    if (!(perMin > 0)) return;
    const want = perMin / this.vardiffTargetPerMin;     // difficulty that yields the target share rate
    const ratio = Math.min(16, Math.max(1 / 16, want / s.diff));
    if (ratio > 0.8 && ratio < 1.25) return;
    const nd = Math.min(this.diffCap(), Math.max(this.minDifficulty, s.diff * ratio));
    if (Math.abs(nd - s.diff) / s.diff < 0.05) return;
    s.diff = nd; this.#sendDiff(s);
    this.emit('log', `vardiff ${s.worker}: ${+nd.toPrecision(4)}`);
  }
  /** Only set_difficulty, no repeated job: re-sending an identical job makes some ASIC firmware restart its work. In-flight shares at the old difficulty are still credited (prevDiff). */
  #sendDiff(s) { if (s.sentDiff !== s.diff) { s.prevDiff = s.sentDiff ?? null; s.sentDiff = s.diff; this.#send(s, { id: null, method: 'mining.set_difficulty', params: [s.diff] }); } }

  /** Every 10 s: a worker that has gone quiet at a too-high difficulty gets it lowered (a rig that was swapped for a smaller one, a restart). */
  #sweep() {
    const t = this.now();
    for (const s of this.sessions.values()) {
      if (!s.authorized || s.fixedDiff || s.diff <= this.minDifficulty) continue;
      if (t - Math.max(s.vdStart, s.lastShare) > 60_000) { s.diff = Math.max(this.minDifficulty, s.diff / 4); s.vdStart = t; s.vdShares = 0; s.vdCredit = 0; this.#sendDiff(s); this.emit('log', `vardiff ${s.worker}: quiet, easing to ${+s.diff.toPrecision(4)}`); }
    }
  }

  /** Hashrate (H/s) of a worker, from credited share difficulty in the last 5 minutes. */
  hashrate(s, now = Date.now(), windowMs = 300_000) {
    const w = s.window.filter(([t]) => now - t < windowMs);
    if (w.length < 2) return 0;
    const span = Math.max(30_000, now - w[0][0]);
    return w.reduce((a, [, d]) => a + d * this.hashesPerDiff, 0) / (span / 1000);
  }
}
