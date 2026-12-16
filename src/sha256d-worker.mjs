// Hashing worker: scans a nonce range for one job and reports shares that meet the target.
// Auto-discovers the compiled pure-Rust `hartii-sha` native worker (hardware SHA-NI register-resident
// or 8-way AVX2 SIMD) when built (`native-sha/target/release/hartii-sha[.exe]` or `HARTII_SHA_BIN`),
// and seamlessly falls back to the pure-JS midstate scanner (`src/lib/sha256d-fast.mjs`) otherwise.
import { parentPort } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { HeaderScanner } from './lib/sha256d-fast.mjs';

export function discoverNativeShaBin() {
  const envBin = process.env.HARTII_SHA_BIN;
  if (envBin === '0' || envBin === 'off' || envBin === 'false') return null;
  if (envBin && existsSync(envBin)) return envBin;
  const exe = process.platform === 'win32' ? 'hartii-sha.exe' : 'hartii-sha';
  const candidate = fileURLToPath(new URL(`../native-sha/target/release/${exe}`, import.meta.url));
  return existsSync(candidate) ? candidate : null;
}

if (parentPort) {
  const nativeBin = discoverNativeShaBin();
  let nativeProc = null;
  let activeTargets = new Map(); // jobKey -> BigInt target (defense-in-depth 256-bit verification)

  if (nativeBin) {
    try {
      nativeProc = spawn(nativeBin, ['worker'], { stdio: ['pipe', 'pipe', 'ignore'] });
      nativeProc.on('error', () => { nativeProc = null; });
      nativeProc.on('exit', () => { nativeProc = null; });
      const rl = createInterface({ input: nativeProc.stdout });
      rl.on('line', (line) => {
        if (!line) return;
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.type === 'hashes') {
          parentPort.postMessage({ type: 'hashes', count: Number(msg.count) || 0 });
        } else if (msg.type === 'share') {
          const tgt = activeTargets.get(msg.jobKey);
          if (tgt !== undefined && BigInt('0x' + msg.hash) <= tgt) {
            parentPort.postMessage({
              type: 'share',
              jobKey: msg.jobKey,
              nonce: Number(msg.nonce) >>> 0,
              hash: msg.hash,
            });
          }
        } else if (msg.type === 'exhausted') {
          parentPort.postMessage({ type: 'exhausted', jobKey: msg.jobKey });
        }
      });
    } catch {
      nativeProc = null;
    }
  }

  let current = null; // JS fallback job state

  parentPort.on('message', (msg) => {
    if (msg.type === 'job') {
      const target = BigInt(msg.target);
      activeTargets.set(msg.jobKey, target);
      if (activeTargets.size > 16) activeTargets.delete(activeTargets.keys().next().value);

      if (nativeProc && nativeProc.stdin?.writable) {
        current = null;
        nativeProc.stdin.write(JSON.stringify({
          type: 'job',
          jobKey: msg.jobKey,
          header: msg.header,
          target: msg.target,
          start: msg.start,
          end: msg.end,
        }) + '\n');
        return;
      }

      const header = Buffer.from(msg.header, 'hex');
      current = { ...msg, scanner: new HeaderScanner(header), target, top: Number(target >> 224n) };
      setImmediate(scanJs);
    } else if (msg.type === 'stop') {
      current = null;
      if (nativeProc && nativeProc.stdin?.writable) {
        nativeProc.stdin.write('{"type":"stop"}\n');
      }
    }
  });

  function scanJs() {
    const job = current;
    if (!job) return;
    const { scanner, target, top } = job;
    let hashes = 0;
    const batch = 50_000;
    const stop = Math.min(job.start + batch, job.end);
    for (let n = job.start; n < stop; n++) {
      hashes++;
      if (scanner.top(n) > top) continue;
      const h = scanner.last();
      const display = Buffer.from(h).reverse();
      if (BigInt('0x' + display.toString('hex')) <= target) {
        parentPort.postMessage({
          type: 'share',
          jobKey: job.jobKey,
          nonce: n >>> 0,
          hash: display.toString('hex'),
        });
      }
    }
    parentPort.postMessage({ type: 'hashes', count: hashes });
    if (current !== job) return;
    job.start = stop;
    if (job.start >= job.end) {
      parentPort.postMessage({ type: 'exhausted', jobKey: job.jobKey });
      return;
    }
    setImmediate(scanJs);
  }
}
