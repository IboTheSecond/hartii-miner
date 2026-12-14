// Local stratum v1 server for SHA-256 ASICs. Conventions follow go-quai stratum/server.go:
// prevhash word-swapped, version/nbits/ntime as %08x, diff 1 = 2^32 hashes, user = address.worker, password d=<diff>.
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { sha256d, scryptHash, buildCoinbase, merkleRoot, buildHeader, hashToBig, diffToTarget } from '../lib/btc.mjs';
import { notifyParams } from './jobs.mjs';

export const ERR = {
  OTHER: [20, 'Other/Unknown'], STALE: [21, 'Job not found (stale)'], DUP: [22, 'Duplicate share'],
  LOW: [23, 'Low difficulty share'], UNAUTH: [24, 'Unauthorized worker'], NOSUB: [25, 'Not subscribed'],
};
const VERSION_MASK = 0x1fffe000; // BIP320

export function parsePassword(pw) {
  const m = /(?:^|[,;\s])d=([0-9.]+(?:e-?\d+)?)/i.exec(pw || '');
  const d = m ? Number(m[1]) : NaN;
  return Number.isFinite(d) && d > 0 ? d : null;
}
export function parseUser(u) {
  const i = (u || '').indexOf('.');
  return i < 0 ? { address: u || '', worker: 'default' } : { address: u.slice(0, i), worker: u.slice(i + 1) || 'default' };
}

/** Pure share check: rebuild the header the way the miner did and hash it. Does not touch session state. */
export function checkShare(job, { en1, en2, ntime, nonce, versionBits }, versionMask = 0, algo = 'sha256') {
  const cb = buildCoinbase(job.coinb1, en1, en2, job.coinb2);
  const root = merkleRoot(cb, job.branchNatural);
  const version = versionMask && versionBits != null ? ((job.version & ~versionMask) | (versionBits & versionMask)) >>> 0 : job.version;
  const header = buildHeader({ version, prevhashStratum: job.prevhashStratum, merkleRoot: root, ntime, nbits: job.nbits, nonce });
  const digest = algo === 'scrypt' ? scryptHash(header) : sha256d(header);
  return { coinbase: cb, header, digest, hashBig: hashToBig(digest), version };
}

export class StratumServer extends EventEmitter {
  constructor({ algo = 'sha256', host = '0.0.0.0', port = 3333, en1Size = 2, startDifficulty = 1024, minDifficulty = 0.001, maxDifficulty = 4294967296,
    vardiffTargetPerMin = 15, vardiffRetargetMs = 30_000, maxJobs = 24 } = {}) {
    super();
    Object.assign(this, { algo, diff1Bits: algo === 'scrypt' ? 240 : 224, hashesPerDiff: algo === 'scrypt' ? 2 ** 16 : 2 ** 32, host, port, en1Size, startDifficulty, minDifficulty, maxDifficulty, vardiffTargetPerMin, vardiffRetargetMs, maxJobs });
    this.sessions = new Map(); this.jobs = new Map(); this.current = null;
    this.nextSid = 1; this.server = null;
    this.totals = { accepted: 0, rejected: 0, reasons: {}, started: Date.now() };
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server = net.createServer((sock) => this.#onConn(sock));
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => { this.port = this.server.address().port; resolve(this.port); });
    });
  }
  close() { for (const s of this.sessions.values()) s.sock.destroy(); return new Promise((r) => (this.server ? this.server.close(() => r()) : r())); }

  /** Install a new job and push it to every authorized worker. clean = miners must drop older work. */
  setJob(job, clean = true) {
    this.jobs.set(job.id, job);
    if (clean) for (const [id, j] of this.jobs) if (id !== job.id) this.jobs.delete(id);
    while (this.jobs.size > this.maxJobs) this.jobs.delete(this.jobs.keys().next().value);
    this.current = job;
    for (const s of this.sessions.values()) if (s.authorized) this.#sendJob(s, clean);
  }

  #onConn(sock) {
    if (this.sessions.size >= 65000) return sock.destroy();
    const sid = this.nextSid++;
    const en1 = (sid & ((2 ** (8 * this.en1Size)) - 1)).toString(16).padStart(this.en1Size * 2, '0');
    const s = { sid, sock, en1, subscribed: false, authorized: false, user: null, address: '', worker: '', fixedDiff: null,
      diff: this.startDifficulty, prevDiff: null, versionMask: 0, accepted: 0, rejected: 0, lastShare: 0, since: Date.now(),
      window: [], vdStart: Date.now(), vdShares: 0, remote: sock.remoteAddress };
    this.sessions.set(sid, s);
    sock.setEncoding('utf8'); sock.setNoDelay(true);
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      if (buf.length > 65536) return sock.destroy();
      let i; while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        try { this.#handle(s, msg); } catch (e) { this.emit('log', `worker ${s.worker || sid}: ${e.message}`); }
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => { this.sessions.delete(sid); this.emit('disconnect', s); });
    this.emit('connect', s);
  }

  #send(s, obj) { if (!s.sock.destroyed) s.sock.write(JSON.stringify(obj) + '\n'); }
  #reply(s, id, result, error = null) { this.#send(s, { id, result, error }); }

  #handle(s, m) {
    switch (m.method) {
      case 'mining.configure': {
        const exts = m.params?.[0] || [], opts = m.params?.[1] || {}, res = {};
        if (exts.includes('version-rolling')) {
          const asked = parseInt(opts['version-rolling.mask'] || 'ffffffff', 16) >>> 0;
          s.versionMask = (asked & VERSION_MASK) >>> 0;
          res['version-rolling'] = true; res['version-rolling.mask'] = s.versionMask.toString(16).padStart(8, '0');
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
        if (!s.fixedDiff && Number.isFinite(d) && d > 0) s.diff = Math.min(this.maxDifficulty, Math.max(this.minDifficulty, d));
        return this.#reply(s, m.id, true);
      }
      case 'mining.authorize': {
        if (!s.subscribed) return this.#reply(s, m.id, false, ERR.NOSUB);
        const { address, worker } = parseUser(m.params?.[0]);
        s.user = m.params?.[0]; s.address = address; s.worker = worker;
        const d = parsePassword(m.params?.[1]);
        if (d) { s.fixedDiff = d; s.diff = d; }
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
    this.totals.reasons[err[1]] = (this.totals.reasons[err[1]] || 0) + 1;
    this.#reply(s, id, false, [err[0], err[1] + (why ? `: ${why}` : ''), null]);
    this.emit('share', { session: s, accepted: false, reason: err[1] });
  }

  #submit(s, m) {
    if (!s.authorized) return this.#reply(s, m.id, false, ERR.UNAUTH);
    const [, jobId, en2, ntimeHex, nonceHex, vbHex] = m.params || [];
    const job = this.jobs.get(jobId);
    if (!job) return this.#reject(s, m.id, ERR.STALE);
    const hexOk = (v, n) => typeof v === 'string' && v.length === n && /^[0-9a-fA-F]+$/.test(v);
    if (!hexOk(en2, job.en2Size * 2) || !hexOk(ntimeHex, 8) || !hexOk(nonceHex, 8)) return this.#reject(s, m.id, ERR.OTHER, 'malformed submit');
    const ntime = parseInt(ntimeHex, 16), nonce = parseInt(nonceHex, 16);
    if (ntime < job.mintime || ntime > job.ntime + 7200) return this.#reject(s, m.id, ERR.OTHER, 'ntime out of range');
    const versionBits = vbHex != null && hexOk(vbHex, 8) ? parseInt(vbHex, 16) >>> 0 : null;
    const key = `${s.en1}:${en2.toLowerCase()}:${ntime}:${nonce}:${versionBits}`;
    if (job.seen.has(key)) return this.#reject(s, m.id, ERR.DUP);
    job.seen.add(key);

    const r = checkShare(job, { en1: s.en1, en2: en2.toLowerCase(), ntime, nonce, versionBits }, s.versionMask, this.algo);
    // Network-level candidates are forwarded whatever the worker difficulty is: a genuine hash is a genuine hash.
    const quaiHit = r.hashBig <= job.quaiTarget;
    const hathorHit = !!job.hathor && r.hashBig < job.hathor.target;
    if (quaiHit || hathorHit) this.emit('candidate', { session: s, job, ...r, quaiHit, hathorHit, en1: s.en1, en2: en2.toLowerCase(), ntime, nonce });

    const okTarget = diffToTarget(s.diff, this.diff1Bits), prevTarget = s.prevDiff ? diffToTarget(s.prevDiff, this.diff1Bits) : 0n;
    if (r.hashBig > okTarget && r.hashBig > prevTarget) return this.#reject(s, m.id, ERR.LOW);
    const credited = r.hashBig <= okTarget ? s.diff : s.prevDiff;
    s.accepted++; this.totals.accepted++; s.lastShare = Date.now();
    s.window.push([Date.now(), credited]); if (s.window.length > 400) s.window.shift();
    this.#reply(s, m.id, true);
    this.emit('share', { session: s, accepted: true, diff: credited });
    this.#vardiff(s);
  }

  #vardiff(s) {
    if (s.fixedDiff) return;
    s.vdShares++;
    const el = Date.now() - s.vdStart;
    if (el < this.vardiffRetargetMs && s.vdShares < 40) return;
    const perMin = s.vdShares / (el / 60000);
    const ratio = Math.min(4, Math.max(0.25, perMin / this.vardiffTargetPerMin));
    s.vdStart = Date.now(); s.vdShares = 0;
    if (ratio > 0.7 && ratio < 1.4) return;
    const nd = Math.min(this.maxDifficulty, Math.max(this.minDifficulty, s.diff * ratio));
    if (nd === s.diff) return;
    s.diff = nd; this.#sendJob(s, false);
    this.emit('log', `vardiff ${s.worker}: ${nd.toFixed(3)}`);
  }

  /** Hashrate (H/s) of a worker, from credited share difficulty in the last 5 minutes. */
  hashrate(s, now = Date.now()) {
    const w = s.window.filter(([t]) => now - t < 300_000);
    if (w.length < 2) return 0;
    const span = Math.max(30_000, now - w[0][0]);
    return w.reduce((a, [, d]) => a + d * this.hashesPerDiff, 0) / (span / 1000);
  }
}
