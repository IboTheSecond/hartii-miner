// Opt-in HashGate Local Hardware Pass daemon (127.0.0.1:8402).
// Pure Node 20+ stdlib (node:http, node:crypto). Zero external dependencies.
// Security invariants:
// - Strictly loopback-only bind (127.0.0.1 / ::1 / localhost) + Host header DNS-rebinding guard.
// - Never emits wildcard CORS (Access-Control-Allow-Origin: * is forbidden everywhere).
// - Requires explicit pairing token via POST /pair for eligible HTTPS or loopback origins.
// - Enforces single-flight execution, per-origin & global rate/hash budgets, per-solve iteration caps, and hard solve timeout.
import http from 'node:http';
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { VERSION } from './constants.mjs';
import { HeaderScanner } from './lib/sha256d-fast.mjs';

export const DEFAULT_HASHGATE_PORT = 8402;
export const HASHGATE_PROFILES = ['quai/scrypt-v1', 'quai/sha256d-v1'];

const sha256 = (b) => createHash('sha256').update(b).digest();
const sha256d = (b) => sha256(sha256(b));

const isLoopbackBindHost = (h) => h === '127.0.0.1' || h === '::1' || h === 'localhost';

function isLoopbackHostHeader(rawHost) {
  if (rawHost === undefined || rawHost === '') return true;
  if (Array.isArray(rawHost)) return false;
  const h = String(rawHost).trim().toLowerCase();
  if (!h || h.length > 255) return false;
  const hostOnly = h.startsWith('[')
    ? h.replace(/^\[([^\]]+)\](?::\d{1,5})?$/, '$1')
    : h.replace(/:\d{1,5}$/, '');
  return hostOnly === 'localhost' || hostOnly === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostOnly);
}

export function isEligibleBrowserOrigin(rawOrigin) {
  try {
    const raw = String(rawOrigin ?? '');
    const u = new URL(raw);
    if (u.origin.toLowerCase() !== raw.toLowerCase()) return false;
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function constantTimeMatch(got, expected) {
  const a = Buffer.from(String(got ?? ''));
  const b = Buffer.from(String(expected ?? ''));
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

function le32(hexStr) {
  const clean = String(hexStr ?? '').replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{8}$/.test(clean)) throw new Error('invalid_u32_hex');
  const b = Buffer.alloc(4);
  b.writeUInt32LE(parseInt(clean, 16) >>> 0, 0);
  return b;
}

const isHex = (s, len = null) => typeof s === 'string' && (len == null ? s.length % 2 === 0 && s.length > 0 : s.length === len) && /^[0-9a-fA-F]+$/.test(s);

/** Build 80-byte Quai Stratum header byte-identical to HashGate buildQuaiHeader(). */
export function buildQuaiHeader(work, sol) {
  if (!work || typeof work !== 'object') throw new Error('missing_work_template');
  if (work.extraNonce2Size !== 4) throw new Error('extraNonce2Size must be 4');
  if (!isHex(work.coinbase1) || !isHex(work.extraNonce1) || !isHex(work.coinbase2) || !isHex(work.previousBlockHash, 64)) {
    throw new Error('invalid_work_hex_fields');
  }
  if (!isHex(work.version, 8) || !isHex(work.bits, 8) || !isHex(work.time, 8)) {
    throw new Error('invalid_work_header_fields');
  }
  if (!/^0x[0-9a-f]{8}$/.test(sol?.extraNonce2) || !/^0x[0-9a-f]{8}$/.test(sol?.time) || !/^0x[0-9a-f]{8}$/.test(sol?.nonce)) {
    throw new Error('invalid solution hex fields');
  }
  if (sol.time !== '0x' + work.time.toLowerCase()) throw new Error('time rolling not negotiated');
  let merkle = sha256d(
    Buffer.concat([
      Buffer.from(work.coinbase1, 'hex'),
      Buffer.from(work.extraNonce1, 'hex'),
      Buffer.from(sol.extraNonce2.slice(2), 'hex'),
      Buffer.from(work.coinbase2, 'hex'),
    ]),
  );
  for (const br of work.merkleBranches ?? []) {
    if (!isHex(br, 64)) throw new Error('invalid_merkle_branch');
    merkle = sha256d(Buffer.concat([merkle, Buffer.from(br, 'hex')]));
  }
  const prev = Buffer.from(work.previousBlockHash, 'hex');
  for (let i = 0; i < 32; i += 4) prev.subarray(i, i + 4).reverse();
  return Buffer.concat([le32(work.version), prev, merkle, le32(sol.time), le32(work.bits), le32(sol.nonce)]);
}

/** Verify a Quai Scrypt or SHA-256d work proof against target = (2^256 / amount) - 1. */
export function verifyWorkProof(profile, network, amountStr, work, sol) {
  const header = buildQuaiHeader(work, sol);
  const digest = profile === 'quai/sha256d-v1'
    ? sha256d(header)
    : profile === 'quai/scrypt-v1'
      ? scryptSync(header, header, 32, { N: 1024, r: 1, p: 1 })
      : (() => { throw new Error('unsupported profile'); })();
  const amt = BigInt(amountStr);
  if (amt <= 0n) throw new Error('invalid_amount');
  const score = BigInt('0x' + Buffer.from(digest).reverse().toString('hex'));
  const target = (1n << 256n) / amt - 1n;
  if (score > target) throw new Error('invalid_work_target');
  const fingerprint = '0x' + createHash('sha256').update(profile + '\0' + network + '\0').update(header).digest('hex');
  return { score, fingerprint, header, digest };
}

export class HashGatePassServer {
  constructor({
    host = '127.0.0.1',
    port = DEFAULT_HASHGATE_PORT,
    deviceName = 'Hartii Miner Hardware Pass',
    pairingToken = process.env.HASHGATE_MINER_TOKEN ?? '',
    allowedOrigins = [],
    stateFile = null,
    maxAmountScrypt = 1_048_576n,
    maxAmountSha256d = 67_108_864n,
    maxIterationsScrypt = 262_144,
    maxIterationsSha256d = 2_000_000,
    maxSolveMs = 15_000,
    maxSolvesPerOriginPerMin = 10,
    maxGlobalSolvesPerMin = 20,
    maxGlobalHashesPerMin = 4_194_304,
    maxConcurrentSolves = 1,
    maxPairFailsPerMin = 5,
    externalHardwareSolver = null,
    nowFn = () => Date.now(),
  } = {}) {
    const bindHost = String(host || '127.0.0.1').trim();
    if (!isLoopbackBindHost(bindHost)) {
      throw new Error('HashGate Hardware Pass must bind strictly to loopback (127.0.0.1 / ::1 / localhost)');
    }
    const p = Number(port);
    if (!Number.isInteger(p) || p < 0 || p > 65535) {
      throw new Error(`HashGate Hardware Pass port must be 0..65535, got ${port}`);
    }
    this.host = bindHost;
    this.port = p;
    this.deviceName = String(deviceName || 'Hartii Miner Hardware Pass');
    this.pairingToken = String(pairingToken ?? '').trim() || randomBytes(16).toString('hex');
    this.grantSecret = randomBytes(32);
    this.stateFile = stateFile || null;
    this.maxAmountScrypt = BigInt(maxAmountScrypt);
    this.maxAmountSha256d = BigInt(maxAmountSha256d);
    this.maxIterationsScrypt = Math.max(1, Math.floor(Number(maxIterationsScrypt) || 262_144));
    this.maxIterationsSha256d = Math.max(1, Math.floor(Number(maxIterationsSha256d) || 2_000_000));
    this.maxSolveMs = Math.max(1, Math.floor(Number(maxSolveMs) || 15_000));
    this.maxSolvesPerOriginPerMin = Math.max(1, Math.floor(Number(maxSolvesPerOriginPerMin) || 10));
    this.maxGlobalSolvesPerMin = Math.max(1, Math.floor(Number(maxGlobalSolvesPerMin) || 20));
    this.maxGlobalHashesPerMin = Math.max(1, Math.floor(Number(maxGlobalHashesPerMin) || 4_194_304));
    this.maxConcurrentSolves = Math.max(1, Math.floor(Number(maxConcurrentSolves) || 1));
    this.maxPairFailsPerMin = Math.max(1, Math.floor(Number(maxPairFailsPerMin) || 5));
    this.externalHardwareSolver = typeof externalHardwareSolver === 'function' ? externalHardwareSolver : null;
    this.nowFn = nowFn;

    this.approvedOrigins = new Set();
    for (const orig of allowedOrigins || []) {
      if (isEligibleBrowserOrigin(orig)) this.approvedOrigins.add(new URL(orig).origin.toLowerCase());
    }

    this.originBuckets = new Map();
    this.globalWindowStartSec = 0;
    this.globalSolvesInWindow = 0;
    this.globalHashesInWindow = 0;
    this.pairFailWindowSec = 0;
    this.pairFailsInWindow = 0;
    this.activeSolves = 0;
    this.totalSolved = 0;
    this.totalHashes = 0;
    this.startedAt = this.nowFn();
    this.server = null;
  }

  get url() {
    const h = this.host === '::1' ? '[::1]' : this.host;
    return `http://${h}:${this.port}`;
  }

  #mintOriginGrant(normOrigin) {
    return createHmac('sha256', this.grantSecret).update(`miner-grant|${normOrigin}`).digest('base64url');
  }

  approveOrigin(orig) {
    if (!isEligibleBrowserOrigin(orig)) throw new Error(`Ineligible browser origin: ${orig}`);
    const norm = new URL(orig).origin.toLowerCase();
    this.approvedOrigins.add(norm);
    return this.#mintOriginGrant(norm);
  }

  #extractBearer(req) {
    const auth = String(req.headers.authorization ?? '');
    if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
    return String(req.headers['x-hashgate-miner-token'] ?? '').trim();
  }

  #corsHeadersForOrigin(normOrigin) {
    const base = {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    };
    if (!normOrigin) return base;
    // Strict exact origin reflection only (NEVER wildcard '*')
    return {
      ...base,
      'access-control-allow-origin': normOrigin,
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type, Authorization, X-HashGate-Miner-Token',
      'access-control-allow-private-network': 'true',
      vary: 'Origin',
    };
  }

  #verifyCallerAuthorization(req) {
    const rawOrigin = req.headers.origin;
    const token = this.#extractBearer(req);
    if (rawOrigin !== undefined) {
      if (!isEligibleBrowserOrigin(rawOrigin)) {
        return { ok: false, status: 403, error: 'https_origin_required_for_local_network_access', corsOrigin: '' };
      }
      const normOrigin = new URL(String(rawOrigin)).origin.toLowerCase();
      if (!this.approvedOrigins.has(normOrigin)) {
        return { ok: false, status: 403, error: 'origin_not_paired', corsOrigin: '' };
      }
      const validGrant = constantTimeMatch(token, this.#mintOriginGrant(normOrigin)) || constantTimeMatch(token, this.pairingToken);
      if (!validGrant) {
        return { ok: false, status: 401, error: 'invalid_miner_token', corsOrigin: normOrigin };
      }
      return { ok: true, status: 200, error: '', corsOrigin: normOrigin, bucketKey: normOrigin };
    }
    if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'none') {
      return { ok: false, status: 403, error: 'browser_origin_header_required', corsOrigin: '' };
    }
    if (!constantTimeMatch(token, this.pairingToken)) {
      return { ok: false, status: 401, error: 'miner_pairing_token_required', corsOrigin: '' };
    }
    return { ok: true, status: 200, error: '', corsOrigin: '', bucketKey: 'cli-local' };
  }

  #rollGlobalWindow(nowSec) {
    if (nowSec - this.globalWindowStartSec >= 60) {
      this.globalWindowStartSec = nowSec;
      this.globalSolvesInWindow = 0;
      this.globalHashesInWindow = 0;
    }
  }

  #reserveComputeBudget(bucketKey, estimatedHashes) {
    const nowSec = Math.floor(this.nowFn() / 1000);
    this.#rollGlobalWindow(nowSec);
    if (this.globalSolvesInWindow >= this.maxGlobalSolvesPerMin || this.globalHashesInWindow + estimatedHashes > this.maxGlobalHashesPerMin) {
      return { ok: false, error: 'global_miner_budget_exceeded' };
    }
    let b = this.originBuckets.get(bucketKey);
    if (!b || nowSec - b.windowStart >= 60) {
      b = { count: 0, windowStart: nowSec };
    }
    if (b.count >= this.maxSolvesPerOriginPerMin) {
      return { ok: false, error: 'origin_miner_quota_exceeded' };
    }
    b.count++;
    this.originBuckets.set(bucketKey, b);
    this.globalSolvesInWindow++;
    return { ok: true, error: '' };
  }

  #recordActualHashes(guesses) {
    this.globalHashesInWindow += guesses;
    this.totalHashes += guesses;
  }

  async #solveNative(offer, remainingGlobalHashBudget) {
    const profile = offer?.extra?.profile;
    const job = offer?.extra?.job;
    if (!job?.work || (profile !== 'quai/scrypt-v1' && profile !== 'quai/sha256d-v1')) {
      const err = new Error('Unsupported work profile');
      err.statusCode = 400;
      throw err;
    }
    let amt;
    try {
      amt = BigInt(offer.amount);
    } catch {
      const err = new Error('invalid_offer_amount');
      err.statusCode = 400;
      throw err;
    }
    const cap = profile === 'quai/scrypt-v1' ? this.maxAmountScrypt : this.maxAmountSha256d;
    if (amt <= 0n || amt > cap) {
      const err = new Error(`Offer amount ${amt} exceeds local hardware guardrail (${cap})`);
      err.statusCode = 400;
      throw err;
    }
    const target = (1n << 256n) / amt - 1n;
    const targetTop = Number(target >> 224n);
    const extraNonce2 = '0x' + randomBytes(4).toString('hex');
    const timeHex = '0x' + String(job.work.time ?? '').replace(/^0x/i, '').toLowerCase();
    const startNonce = randomBytes(4).readUInt32LE(0);
    const baseHeader = buildQuaiHeader(job.work, {
      extraNonce2,
      time: timeHex,
      nonce: '0x00000000',
    });

    const profileIterCap = profile === 'quai/scrypt-v1' ? this.maxIterationsScrypt : this.maxIterationsSha256d;
    const maxTries = Math.min(remainingGlobalHashBudget, profileIterCap, Math.max(8192, Number(amt) * 10));
    if (maxTries <= 0) {
      const err = new Error('global_miner_budget_exceeded');
      err.statusCode = 429;
      throw err;
    }

    const started = this.nowFn();
    const deadline = started + this.maxSolveMs;
    const isSha = profile === 'quai/sha256d-v1';
    const scanner = isSha ? new HeaderScanner(baseHeader) : null;
    const yieldMask = isSha ? 0x0fff : 0x7f;

    for (let i = 0; i < maxTries; i++) {
      if ((i & 0x3f) === 0 && i > 0 && this.nowFn() >= deadline) {
        this.#recordActualHashes(i);
        const err = new Error('solve_timeout');
        err.statusCode = 408;
        throw err;
      }
      if ((i & yieldMask) === 0 && i > 0) {
        // Keep GET /status and POST /pair responsive during long solves.
        await new Promise((r) => setImmediate(r));
      }
      const nonce = (startNonce + i) >>> 0;
      let digest = null;
      if (isSha) {
        const top = scanner.top(nonce);
        if (top > targetTop) continue;
        digest = scanner.last();
      } else {
        baseHeader.writeUInt32LE(nonce, 76);
        digest = scryptSync(baseHeader, baseHeader, 32, { N: 1024, r: 1, p: 1 });
        if (digest.readUInt32LE(28) > targetTop) continue;
      }
      const score = BigInt('0x' + Buffer.from(digest).reverse().toString('hex'));
      if (score <= target) {
        this.totalSolved++;
        this.#recordActualHashes(i + 1);
        return {
          guesses: i + 1,
          elapsedMs: Math.max(0, this.nowFn() - started),
          device: this.deviceName,
          engine: isSha ? 'midstate-sha256d' : 'node-scrypt-1024',
          profile,
          solution: {
            extraNonce2,
            time: timeHex,
            nonce: '0x' + nonce.toString(16).padStart(8, '0'),
          },
        };
      }
    }
    this.#recordActualHashes(maxTries);
    const err = new Error('solve_budget_exhausted');
    err.statusCode = 429;
    throw err;
  }

  async #readJsonLimited(req, maxBytes = 65_536) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > maxBytes) {
        const err = new Error('payload_too_large');
        err.statusCode = 413;
        throw err;
      }
      chunks.push(c);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    return JSON.parse(raw || '{}');
  }

  /** Public status object (never includes pairingToken or grantSecret). */
  statusSnapshot() {
    const nowSec = Math.floor(this.nowFn() / 1000);
    this.#rollGlobalWindow(nowSec);
    return {
      ok: true,
      device: this.deviceName,
      version: VERSION,
      profiles: [...HASHGATE_PROFILES],
      pairedOrigins: [...this.approvedOrigins],
      maxGlobalHashesPerMin: this.maxGlobalHashesPerMin,
      globalHashesUsedInWindow: this.globalHashesInWindow,
      maxGlobalSolvesPerMin: this.maxGlobalSolvesPerMin,
      globalSolvesUsedInWindow: this.globalSolvesInWindow,
      maxIterationsScrypt: this.maxIterationsScrypt,
      maxIterationsSha256d: this.maxIterationsSha256d,
      maxSolveMs: this.maxSolveMs,
      activeSolves: this.activeSolves,
      totalSolved: this.totalSolved,
      totalHashes: this.totalHashes,
      uptimeSec: Math.max(0, Math.round((this.nowFn() - this.startedAt) / 1000)),
    };
  }

  /** Safe summary for MinerApp.snapshot() / status.json (never leaks pairingToken). */
  publicSummary() {
    const st = this.statusSnapshot();
    return {
      enabled: true,
      url: this.url,
      port: this.port,
      device: st.device,
      profiles: st.profiles,
      pairedOriginsCount: st.pairedOrigins.length,
      totalSolved: st.totalSolved,
      totalHashes: st.totalHashes,
      activeSolves: st.activeSolves,
    };
  }

  async #handle(req, res) {
    req.on('error', () => {});
    res.on('error', () => {});

    const sendJson = (code, headers, body) => {
      res.writeHead(code, { ...headers, 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    try {
      if (!isLoopbackHostHeader(req.headers.host)) {
        return sendJson(403, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }, { ok: false, error: 'forbidden_host' });
      }

      const pathname = (req.url || '/').split('?')[0];
      const rawOrigin = req.headers.origin;
      const eligibleOrigin = rawOrigin && isEligibleBrowserOrigin(rawOrigin) ? new URL(String(rawOrigin)).origin.toLowerCase() : '';

      if (req.method === 'OPTIONS') {
        if (pathname === '/pair' && eligibleOrigin) {
          res.writeHead(204, this.#corsHeadersForOrigin(eligibleOrigin));
          res.end();
          return;
        }
        if (eligibleOrigin && this.approvedOrigins.has(eligibleOrigin)) {
          res.writeHead(204, this.#corsHeadersForOrigin(eligibleOrigin));
          res.end();
          return;
        }
        res.writeHead(403, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.end();
        return;
      }

      if (req.method === 'POST' && pathname === '/pair') {
        if (!eligibleOrigin) {
          return sendJson(403, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }, { ok: false, error: 'https_origin_required_for_pairing' });
        }
        const nowSec = Math.floor(this.nowFn() / 1000);
        if (nowSec - this.pairFailWindowSec >= 60) {
          this.pairFailWindowSec = nowSec;
          this.pairFailsInWindow = 0;
        }
        if (this.pairFailsInWindow >= this.maxPairFailsPerMin) {
          return sendJson(429, this.#corsHeadersForOrigin(eligibleOrigin), { ok: false, error: 'pairing_rate_limited' });
        }
        const body = await this.#readJsonLimited(req, 4096);
        const submittedCode = String(body?.pairingToken ?? '').trim();
        if (!constantTimeMatch(submittedCode, this.pairingToken)) {
          this.pairFailsInWindow++;
          return sendJson(401, this.#corsHeadersForOrigin(eligibleOrigin), { ok: false, error: 'invalid_pairing_token' });
        }
        this.approvedOrigins.add(eligibleOrigin);
        const originToken = this.#mintOriginGrant(eligibleOrigin);
        return sendJson(200, this.#corsHeadersForOrigin(eligibleOrigin), { ok: true, origin: eligibleOrigin, originToken });
      }

      const auth = this.#verifyCallerAuthorization(req);
      if (!auth.ok) {
        return sendJson(auth.status, this.#corsHeadersForOrigin(auth.corsOrigin), { ok: false, error: auth.error });
      }

      if (req.method === 'GET' && (pathname === '/status' || pathname === '/')) {
        return sendJson(200, this.#corsHeadersForOrigin(auth.corsOrigin), this.statusSnapshot());
      }

      if (req.method === 'POST' && pathname === '/solve') {
        if (this.activeSolves >= this.maxConcurrentSolves) {
          return sendJson(429, this.#corsHeadersForOrigin(auth.corsOrigin), { ok: false, error: 'miner_busy' });
        }
        const body = await this.#readJsonLimited(req, 65_536);
        const offer = body?.offer ?? body;
        const profile = offer?.extra?.profile;
        if (!offer?.extra?.job?.work || (profile !== 'quai/scrypt-v1' && profile !== 'quai/sha256d-v1')) {
          return sendJson(400, this.#corsHeadersForOrigin(auth.corsOrigin), { ok: false, error: 'Unsupported work profile' });
        }
        let amt;
        try { amt = BigInt(offer?.amount); } catch { amt = 0n; }
        if (amt <= 0n) {
          return sendJson(400, this.#corsHeadersForOrigin(auth.corsOrigin), { ok: false, error: 'invalid_offer_amount' });
        }
        const cap = profile === 'quai/scrypt-v1' ? this.maxAmountScrypt : this.maxAmountSha256d;
        if (amt > cap) {
          return sendJson(400, this.#corsHeadersForOrigin(auth.corsOrigin), { ok: false, error: `Offer amount ${amt} exceeds local hardware guardrail (${cap})` });
        }
        const estHashes = Math.max(1, Number(amt));
        if (!Number.isFinite(estHashes) || estHashes <= 0) {
          return sendJson(400, this.#corsHeadersForOrigin(auth.corsOrigin), { ok: false, error: 'invalid_offer_amount' });
        }
        const budget = this.#reserveComputeBudget(auth.bucketKey, estHashes);
        if (!budget.ok) {
          return sendJson(429, this.#corsHeadersForOrigin(auth.corsOrigin), { ok: false, error: budget.error });
        }

        this.activeSolves++;
        try {
          const remainingBudget = Math.max(0, this.maxGlobalHashesPerMin - this.globalHashesInWindow);
          const result = this.externalHardwareSolver
            ? await this.externalHardwareSolver(offer)
            : await this.#solveNative(offer, remainingBudget);
          if (this.externalHardwareSolver) {
            this.totalSolved++;
            this.#recordActualHashes(Number(result?.guesses ?? estHashes));
          }
          return sendJson(200, this.#corsHeadersForOrigin(auth.corsOrigin), { ok: true, ...result });
        } catch (err) {
          const status = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
          return sendJson(status, this.#corsHeadersForOrigin(auth.corsOrigin), { ok: false, error: err instanceof Error ? err.message : String(err) });
        } finally {
          this.activeSolves--;
        }
      }

      return sendJson(404, this.#corsHeadersForOrigin(auth.corsOrigin), { ok: false, error: 'not_found' });
    } catch (err) {
      const code = err?.statusCode === 413 ? 413 : 400;
      return sendJson(code, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }, { ok: false, error: code === 413 ? 'payload_too_large' : 'bad_request' });
    }
  }

  #writeStateFile() {
    if (!this.stateFile) return;
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true });
      const payload = JSON.stringify({
        url: this.url,
        host: this.host,
        port: this.port,
        device: this.deviceName,
        pairingToken: this.pairingToken,
        pid: process.pid,
        startedAt: this.startedAt,
      }, null, 2) + '\n';
      writeFileSync(this.stateFile, payload, { mode: 0o600 });
      try { chmodSync(this.stateFile, 0o600); } catch { /* Windows */ }
    } catch { /* best effort */ }
  }

  #removeStateFile() {
    if (!this.stateFile) return;
    try { rmSync(this.stateFile, { force: true }); } catch { /* ignore */ }
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => { this.#handle(req, res); });
      this.server.requestTimeout = Math.max(20_000, this.maxSolveMs + 5000);
      this.server.headersTimeout = 5000;
      this.server.maxHeadersCount = 32;
      this.server.keepAliveTimeout = 2000;
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        const addr = this.server.address();
        if (addr && typeof addr === 'object') this.port = addr.port;
        this.startedAt = this.nowFn();
        this.#writeStateFile();
        resolve(this.port);
      });
    });
  }

  close() {
    this.#removeStateFile();
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      const s = this.server;
      this.server = null;
      s.closeAllConnections?.();
      s.close(() => resolve());
    });
  }
}

export async function startHashGatePassServer(opts = {}) {
  const srv = new HashGatePassServer(opts);
  await srv.listen();
  return srv;
}
