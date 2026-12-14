// Hashing worker: scans a nonce range for one job and reports shares that meet the target.
// Uses a JS midstate SHA-256 (src/lib/sha256d-fast.mjs), about 4-5x faster than two node:crypto createHash calls per hash.
import { parentPort } from 'node:worker_threads';
import { HeaderScanner } from './lib/sha256d-fast.mjs';

let current = null; // { jobKey, scanner, top, target (BigInt), start, end }

parentPort.on('message', (msg) => {
  if (msg.type === 'job') {
    const header = Buffer.from(msg.header, 'hex'); const target = BigInt(msg.target);
    current = { ...msg, scanner: new HeaderScanner(header), target, top: Number(target >> 224n) };
    setImmediate(scan);
  } else if (msg.type === 'stop') {
    current = null;
  }
});

function scan() {
  const job = current;
  if (!job) return;
  const { scanner, target, top } = job;
  let hashes = 0;
  const batch = 50_000; // still picks up a new job within a few tens of milliseconds
  const stop = Math.min(job.start + batch, job.end);
  for (let n = job.start; n < stop; n++) {
    hashes++;
    if (scanner.top(n) > top) continue;
    const h = scanner.last(); const display = Buffer.from(h).reverse();
    if (BigInt('0x' + display.toString('hex')) <= target) parentPort.postMessage({ type: 'share', jobKey: job.jobKey, nonce: n >>> 0, hash: display.toString('hex') });
  }
  parentPort.postMessage({ type: 'hashes', count: hashes });
  if (current !== job) return; // a new job arrived
  job.start = stop;
  if (job.start >= job.end) { parentPort.postMessage({ type: 'exhausted', jobKey: job.jobKey }); return; }
  setImmediate(scan);
}
