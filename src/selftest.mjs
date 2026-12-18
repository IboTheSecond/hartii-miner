// `hartii-miner test`: fully offline. Real pool + real job builder + the bundled CPU miner, fixture templates, no network, nothing submitted.
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { MinerApp } from './app.mjs';
import { QuaiClient } from './quai/client.mjs';
import { HathorClient } from './hathor/client.mjs';
import { DEFAULT_TEST_QUAI_ADDRESS } from './constants.mjs';

const fx = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
export const fixtureClients = () => ({
  quai: new QuaiClient({ fetchImpl: async () => ({ ok: true, json: async () => ({ result: fx('quai-sha-template.json').result }) }) }),
  hathor: new HathorClient({ fetchImpl: async () => ({ ok: true, json: async () => fx('hathor-template.json') }) }),
});

export async function selftest({ shares = 3, diff = 0.00005, timeoutMs = 90_000, log = console.log } = {}) {
  const app = new MinerApp({ quaiAddress: DEFAULT_TEST_QUAI_ADDRESS, host: '127.0.0.1', port: 0, hathor: true, scrypt: false, dryRun: true, hathorGuard: 'off', startDifficulty: diff, quaiPollMs: 60_000, hathorPollMs: 60_000 }, fixtureClients());
  await app.start();
  await new Promise((r) => setTimeout(r, 300));
  const port = app.sha.port;
  log(`self-test: local pool on 127.0.0.1:${port}, bundled CPU miner at difficulty ${diff}, waiting for ${shares} accepted shares...`);
  const child = spawn(process.execPath, [new URL('./miner.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), '--pool', `127.0.0.1:${port}`, '--user', `${DEFAULT_TEST_QUAI_ADDRESS}.selftest`, '--pass', `d=${diff}`, '--threads', '1', '--shares', String(shares), '--minutes', '2'], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  const code = await new Promise((r) => child.on('close', r));
  clearTimeout(timer);
  const snap = app.snapshot();
  await app.stop();
  const ok = code === 0 && snap.shares.accepted >= shares && snap.shares.rejected === 0 && snap.hathorJob?.active === true;
  log(`pool saw ${snap.shares.accepted} accepted, ${snap.shares.rejected} rejected; Hathor commitment in job: ${snap.hathorJob?.active ? 'yes' : 'no'}; miner exit ${code}`);
  log(ok ? 'SELF-TEST PASSED' : 'SELF-TEST FAILED');
  return { ok, snap, minerOutput: out };
}
