// Hashing worker: scans a nonce range for one job and reports shares that meet the target.
import { parentPort } from 'node:worker_threads';
import { createHash } from 'node:crypto';

const sha256d = (buf) => createHash('sha256').update(createHash('sha256').update(buf).digest()).digest();

let current = null; // { jobKey, header (Buffer 80), target (BigInt), start, end }

parentPort.on('message', (msg) => {
  if (msg.type === 'job') {
    current = { ...msg, header: Buffer.from(msg.header, 'hex'), target: BigInt(msg.target) };
    setImmediate(scan);
  } else if (msg.type === 'stop') {
    current = null;
  }
});

function scan() {
  const job = current;
  if (!job) return;
  const { header, target } = job;
  const top = target >> 224n;
  let hashes = 0;
  const batch = 5_000; // small batches so a new job is picked up within milliseconds
  const stop = Math.min(job.start + batch, job.end);
  for (let n = job.start; n < stop; n++) {
    header.writeUInt32LE(n >>> 0, 76);
    const h = sha256d(header);
    hashes++;
    // Compare as a little-endian 256-bit number; quick reject on the top 4 bytes first.
    if (BigInt(h.readUInt32LE(28)) > top) continue;
    const value = BigInt('0x' + Buffer.from(h).reverse().toString('hex'));
    if (value <= target) parentPort.postMessage({ type: 'share', jobKey: job.jobKey, nonce: n >>> 0, hash: Buffer.from(h).reverse().toString('hex') });
  }
  parentPort.postMessage({ type: 'hashes', count: hashes });
  if (current !== job) return; // a new job arrived
  job.start = stop;
  if (job.start >= job.end) { parentPort.postMessage({ type: 'exhausted', jobKey: job.jobKey }); return; }
  setImmediate(scan);
}
