// LAN pool hardening shared by all stratum servers. Nothing here executes remote input: every field is validated as data, never evaluated.

const ipv4ToInt = (ip) => { const p = ip.split('.').map(Number); return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n < 256) ? ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0 : null; };
export const normIp = (ip) => String(ip || '').replace(/^::ffff:/i, '');

/** "192.168.1.0/24", "10.0.0.5", "::1" -> matcher. Unparseable entries throw so a typo cannot silently open the pool. */
export function parseAllow(list) {
  const rules = (list || []).map((raw) => {
    const [ip, bitsStr] = String(raw).trim().split('/');
    const n = ipv4ToInt(ip);
    if (n == null) { if (/^[0-9a-f:]+$/i.test(ip) && ip.includes(':') && bitsStr == null) return { v6: ip.toLowerCase() }; throw new Error(`bad allow entry "${raw}" (use 192.168.1.0/24 or a single IP)`); }
    const bits = bitsStr == null ? 32 : Number(bitsStr);
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) throw new Error(`bad prefix in "${raw}"`);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return { net: (n & mask) >>> 0, mask };
  });
  return (ip) => {
    if (!rules.length) return true;
    const a = normIp(ip), n = ipv4ToInt(a);
    return rules.some((r) => (r.v6 ? a.toLowerCase() === r.v6 : n != null && ((n & r.mask) >>> 0) === r.net));
  };
}

export const isLoopback = (h) => /^(127\.|localhost$|::1$)/.test(h || '');

const posCap = (v, def) => { const n = Number(v); return Number.isFinite(n) && n >= 1 ? Math.floor(n) : def; };

/** Per-server connection policy: allowlist, total and per-IP caps, line size, message rate, idle and unauthorised-deadline timeouts. */
export class ConnPolicy {
  constructor({ allow = [], maxConnections = 2000, maxPerIp = 64, maxLineBytes = 4096, maxMsgPerSec = 200, idleMs = 15 * 60_000, authDeadlineMs = 30_000, now = () => Date.now() } = {}) {
    Object.assign(this, {
      maxConnections: posCap(maxConnections, 2000),
      maxPerIp: posCap(maxPerIp, 64),
      maxLineBytes: posCap(maxLineBytes, 4096),
      maxMsgPerSec: posCap(maxMsgPerSec, 200),
      idleMs: posCap(idleMs, 15 * 60_000),
      authDeadlineMs: posCap(authDeadlineMs, 30_000),
      now,
    });
    this.allowed = parseAllow(allow); this.perIp = new Map(); this.total = 0; this.refused = { allow: 0, total: 0, perIp: 0, oversize: 0, rate: 0, idle: 0, unauth: 0 };
  }
  /** @returns {string|null} refusal reason, or null when accepted (the caller must call release() on close) */
  admit(ip) {
    const k = normIp(ip);
    if (!this.allowed(k)) { this.refused.allow++; return 'not on the allowlist'; }
    if (this.total >= this.maxConnections) { this.refused.total++; return 'too many connections'; }
    if ((this.perIp.get(k) || 0) >= this.maxPerIp) { this.refused.perIp++; return 'too many connections from this address'; }
    this.total++; this.perIp.set(k, (this.perIp.get(k) || 0) + 1); return null;
  }
  release(ip) { const k = normIp(ip); this.total = Math.max(0, this.total - 1); const c = (this.perIp.get(k) || 1) - 1; if (c <= 0) this.perIp.delete(k); else this.perIp.set(k, c); }

  /** Wire a socket: size/rate/idle limits. onLine(line) receives each complete line (already length-checked). */
  attach(sock, onLine, { isAuthorized = () => true } = {}) {
    let buf = '', winStart = this.now(), count = 0;
    sock.setEncoding('utf8');
    const kill = (why) => { this.refused[why]++; sock.destroy(); };
    const idle = setInterval(() => {
      if (this.now() - last > this.idleMs) kill('idle');
      else if (!isAuthorized() && this.now() - born > this.authDeadlineMs) kill('unauth');
    }, 5000); idle.unref?.();
    const born = this.now(); let last = born;
    sock.on('close', () => clearInterval(idle));
    sock.on('data', (d) => {
      last = this.now(); buf += d;
      if (buf.length > this.maxLineBytes && buf.indexOf('\n') < 0) return kill('oversize');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (line.length > this.maxLineBytes) return kill('oversize');
        if (this.now() - winStart >= 1000) { winStart = this.now(); count = 0; }
        if (++count > this.maxMsgPerSec) return kill('rate');
        if (line) onLine(line);
      }
      if (buf.length > this.maxLineBytes) return kill('oversize');
    });
  }
}

// --- field validation: every stratum value is checked for type and shape before it is used ---
export const WORKER_RE = /^[A-Za-z0-9_.\-]{1,64}$/;
export const cleanWorker = (w) => { const s = String(w ?? 'default'); return WORKER_RE.test(s) ? s : s.replace(/[^A-Za-z0-9_.\-]/g, '_').slice(0, 64) || 'default'; };
export const isHexN = (v, min, max = min) => typeof v === 'string' && new RegExp(`^[0-9a-fA-F]{${min},${max}}$`).test(v);
export const isStr = (v, max = 256) => typeof v === 'string' && v.length <= max;
/** JSON-RPC envelope: object with a string method <= 64 chars, id number|string|null, params array (or absent). */
export function validEnvelope(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
  if (typeof m.method !== 'string' || m.method.length > 64) return false;
  if (m.id != null && typeof m.id !== 'number' && !(typeof m.id === 'string' && m.id.length <= 64)) return false;
  if (m.params != null && !Array.isArray(m.params)) return false;
  if (m.params && m.params.length > 16) return false;
  return true;
}

// --- output and endpoint safety ---
/** Replace control characters (ANSI escapes, CR, BEL, ...) so text from a remote node or miner cannot rewrite the user's terminal. Keeps \n only when asked. */
export const printable = (s, { newlines = false } = {}) => String(s ?? '').replace(newlines ? /[\x00-\x09\x0b-\x1f\x7f-\x9f]/g : /[\x00-\x1f\x7f-\x9f]/g, '?');
/** Strip full ANSI CSI/OSC escape sequences and any remaining control characters completely (used for untrusted worker/miner labels). */
export const stripAnsi = (s) => String(s ?? '')
  .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, '')
  .replace(/[\x00-\x1f\x7f-\x9f]/g, '');

const PRIVATE_HOST = /^(localhost|\[?::1\]?|127(\.\d{1,3}){3}|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|169\.254(\.\d{1,3}){2}|[^.]+\.local)$/i;
/**
 * A node endpoint decides which address a block pays. Plain http over the internet lets anyone on the path swap the payee, so http is
 * accepted only for loopback and private-network hosts (a go-quai node on your LAN); everything else must be https (wss for websockets).
 * @returns {string|null} a reason when the URL is unsafe, otherwise null
 */
export function unsafeEndpoint(url, { ws = false } = {}) {
  let u; try { u = new URL(String(url)); } catch { return `"${printable(url).slice(0, 80)}" is not a valid URL`; }
  const secure = ws ? 'wss:' : 'https:', plain = ws ? 'ws:' : 'http:';
  if (u.protocol === secure) return null;
  if (u.protocol === plain) return PRIVATE_HOST.test(u.hostname) ? null : `${u.protocol}//${u.hostname} is plain text over the internet: anyone on the path could change the payout address. Use ${secure}//`;
  return `${u.protocol} is not supported (use ${secure}//)`;
}
export function assertSafeEndpoints(list, what, opts) {
  for (const u of [].concat(list ?? [])) { const why = unsafeEndpoint(u, opts); if (why) throw new Error(`${what}: ${why}`); }
}
