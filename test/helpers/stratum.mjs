// Test helpers: a tiny stratum client and a brute-force "ASIC" that finds shares of a chosen quality in a few thousand hashes.
import net from 'node:net';
import { checkShare } from '../../src/pool/server.mjs';

export function stratumClient(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1'); let buf = ''; const msgs = []; const waiters = []; let closed = false;
    sock.setEncoding('utf8');
    sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { msgs.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); waiters.splice(0).forEach((w) => w()); } });
    sock.on('close', () => { closed = true; waiters.splice(0).forEach((w) => w()); });
    sock.on('error', reject);
    const next = async (pred, ms = 5000) => { const t0 = Date.now(); for (;;) { const i = msgs.findIndex(pred); if (i >= 0) return msgs.splice(i, 1)[0]; if (closed) throw new Error('closed'); if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise((r) => { waiters.push(r); setTimeout(r, 100); }); } };
    sock.on('connect', () => resolve({ send: (o) => sock.write(JSON.stringify(o) + '\n'), raw: (s) => sock.write(s), next, close: () => sock.destroy(), isClosed: () => closed }));
  });
}

let rid = 100;
export async function login(c, user, pass = 'x') {
  const id = rid++; c.send({ id, method: 'mining.subscribe', params: ['t'] });
  const sub = await c.next((m) => m.id === id); const id2 = rid++;
  c.send({ id: id2, method: 'mining.authorize', params: [user, pass] });
  const auth = await c.next((m) => m.id === id2);
  return { en1: sub.result[1], authorized: auth.result === true, auth };
}

/** Find a nonce whose hash lies in [lo, hi) (BigInt) for this job and extranonce1; searches en2 and nonce space deterministically. */
export function findShare(job, en1, lo, hi, { start = 0 } = {}) {
  for (let n = start; n < start + 4_000_000; n++) {
    const en2 = (n >>> 16 & 0xffff).toString(16).padStart(4, '0') + '0000', nonce = n & 0xffff;
    const r = checkShare(job, { en1, en2, ntime: job.ntime, nonce, versionBits: null }, 0, 'sha256');
    if (r.hashBig >= lo && r.hashBig < hi) return { en2, nonce, nonceHex: nonce.toString(16).padStart(8, '0'), ntimeHex: job.ntime.toString(16).padStart(8, '0'), hashBig: r.hashBig, next: n + 1 };
  }
  throw new Error('no share found');
}
