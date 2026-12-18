#!/usr/bin/env node
// Hartii Miner v0: our own stratum v1 client + CPU SHA-256d engine for Quai SOAP SHA shares.
// Usage: node src/miner.mjs --pool host:port --user <quaiAddress>.<worker> [--pass d=0.01] [--threads 8] [--minutes 5]
import net from 'node:net';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (!a.startsWith('--')) return acc;
  const eq = a.indexOf('=');
  return eq >= 0 ? [...acc, [a.slice(2, eq), a.slice(eq + 1)]] : [...acc, [a.slice(2), all[i + 1]]];
}, []));
const [host, port] = (args.pool || '127.0.0.1:3333').split(':');
const user = args.user;
const pass = args.pass || 'x';
const threads = Number(args.threads || Math.max(1, os.cpus().length - 4));
const minutes = Number(args.minutes || 5);
const stopAfterShares = Number(args.shares || 0); // exit once this many shares were accepted (used by `hartii-miner test`)
if (!user) { console.error('--user <address>.<worker> is required'); process.exit(2); }

const sha256d = (buf) => createHash('sha256').update(createHash('sha256').update(buf).digest()).digest();
const rev = (hex) => Buffer.from(hex, 'hex').reverse().toString('hex');
const swapWords = (hex) => hex.match(/.{8}/g).map(rev).join('');
const DIFF1 = 0xffffn << 208n; // standard Bitcoin difficulty-1 target

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const stats = { hashes: 0, found: 0, accepted: 0, rejected: 0, rejectReasons: {}, start: Date.now() };

let extranonce1 = '', en2Size = 4, difficulty = 1, job = null, en2Counter = 0, reqId = 10;
const pending = new Map(); // id -> description

const sock = net.connect({ host, port: Number(port) }, () => {
  log(`connected to ${host}:${port}`);
  send('mining.subscribe', ['hartii-miner/0.1']);
});
sock.setEncoding('utf8');
let buf = '';
sock.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (line) handle(JSON.parse(line));
  }
});
sock.on('error', (e) => { log('socket error', e.message); finish(1); });
sock.on('close', () => { log('connection closed'); finish(0); });

function send(method, params, label = method) {
  const id = reqId++;
  pending.set(id, label);
  sock.write(JSON.stringify({ id, method, params }) + '\n');
  return id;
}

function handle(msg) {
  if (msg.method === 'mining.set_difficulty') { difficulty = Number(msg.params[0]); log('difficulty', difficulty); if (job) dispatch(); return; }
  if (msg.method === 'mining.notify') {
    const [id, prevhash, coinb1, coinb2, branch, version, nbits, ntime, clean] = msg.params;
    job = { id, prevhash, coinb1, coinb2, branch, version, nbits, ntime, clean };
    dispatch();
    return;
  }
  if (msg.id != null && pending.has(msg.id)) {
    const what = pending.get(msg.id); pending.delete(msg.id);
    if (what === 'mining.subscribe') {
      if (msg.error) { log('subscribe failed', JSON.stringify(msg.error)); return finish(1); }
      [, extranonce1, en2Size] = msg.result;
      log(`subscribed, extranonce1 ${extranonce1}, extranonce2 size ${en2Size}`);
      send('mining.authorize', [user, pass]);
    } else if (what === 'mining.authorize') {
      log(msg.result ? `authorized ${user}` : `authorize refused: ${JSON.stringify(msg.error)}`);
      if (!msg.result) finish(1);
    } else if (what.startsWith('submit')) {
      if (msg.result === true) { stats.accepted++; log(`share ACCEPTED (${what})`); if (stopAfterShares && stats.accepted >= stopAfterShares) finish(0); }
      else { stats.rejected++; const r = JSON.stringify(msg.error); stats.rejectReasons[r] = (stats.rejectReasons[r] || 0) + 1; log(`share rejected (${what}): ${r}`); }
    }
  }
}

// ---- engine ----
const workers = Array.from({ length: threads }, () => {
  const w = new Worker(new URL('./sha256d-worker.mjs', import.meta.url));
  w.on('message', onWorker);
  return w;
});
const live = new Map(); // jobKey -> { job, en2 }
let currentKey = null;

function dispatch() {
  if (!job || !extranonce1) return;
  const en2 = (en2Counter++).toString(16).padStart(en2Size * 2, '0');
  const coinbase = Buffer.from(job.coinb1 + extranonce1 + en2 + job.coinb2, 'hex');
  let root = sha256d(coinbase);
  for (const b of job.branch) root = sha256d(Buffer.concat([root, Buffer.from(b, 'hex')]));
  const header = rev(job.version) + swapWords(job.prevhash) + root.toString('hex') + rev(job.ntime) + rev(job.nbits) + '00000000';
  const target = DIFF1 * 1_000_000n / BigInt(Math.max(1, Math.round(difficulty * 1_000_000)));
  const jobKey = `${job.id}:${en2}`;
  currentKey = jobKey;
  // Keep the last few jobs: workers finish their current batch on the old job before switching,
  // and the pool still accepts shares for a job it has not expired.
  live.set(jobKey, { job, en2 });
  while (live.size > 16) live.delete(live.keys().next().value);
  const span = Math.floor(0x100000000 / threads);
  workers.forEach((w, k) => w.postMessage({ type: 'job', jobKey, header, target: '0x' + target.toString(16), start: k * span, end: k === threads - 1 ? 0x100000000 : (k + 1) * span }));
}

function onWorker(m) {
  if (m.type === 'hashes') stats.hashes += m.count;
  else if (m.type === 'exhausted') { if (m.jobKey === currentKey) dispatch(); }
  else if (m.type === 'share') {
    const entry = live.get(m.jobKey);
    if (!entry) return;
    stats.found++;
    const nonceHex = m.nonce.toString(16).padStart(8, '0');
    send('mining.submit', [user, entry.job.id, entry.en2, entry.job.ntime, nonceHex], `submit job ${m.jobKey} nonce ${nonceHex}`);
  }
}

// ---- report ----
const timer = setInterval(() => {
  const secs = (Date.now() - stats.start) / 1000;
  log(`hashrate ${(stats.hashes / secs / 1e6).toFixed(2)} MH/s | found ${stats.found} | accepted ${stats.accepted} | rejected ${stats.rejected}`);
}, 15_000);
const stopTimer = setTimeout(() => finish(0), minutes * 60_000);

let done = false;
function finish(code) {
  if (done) return; done = true;
  clearInterval(timer); clearTimeout(stopTimer);
  const secs = (Date.now() - stats.start) / 1000;
  console.log(JSON.stringify({ pool: `${host}:${port}`, threads, seconds: Math.round(secs), hashrateMHs: Number((stats.hashes / secs / 1e6).toFixed(3)), difficulty, found: stats.found, accepted: stats.accepted, rejected: stats.rejected, rejectReasons: stats.rejectReasons }, null, 1));
  workers.forEach((w) => w.terminate());
  sock.destroy();
  process.exitCode = code;
}
