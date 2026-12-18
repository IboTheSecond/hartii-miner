// v0.8.0: safe defaults (hathor off, dryRun on in init), interactive/CLI init guardrails, live allowlist guard, proofs copy-paste format, --pool-fee.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, DEFAULT_TEST_QUAI_ADDRESS } from '../src/constants.mjs';
import { EXAMPLE_CONFIG, EXAMPLE_POOL_CONFIG } from '../src/config.mjs';
import { formatProofLine, readProofEntries } from '../src/proofs.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const VALID_USER_ADDR = '0x0047AA92E8eC858e848d3fC789DDA376536f2d29';

function runCli(args, home) {
  return spawnSync(process.execPath, [join(root, 'src/cli.mjs'), ...args], {
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...process.env, HARTII_MINER_HOME: home },
  });
}

test('v0.8.0 defaults: hathor is OFF by default and fresh init configs start in dryRun', () => {
  assert.equal(DEFAULTS.hathor, false);
  assert.equal(EXAMPLE_CONFIG.hathor, false);
  assert.equal(EXAMPLE_CONFIG.dryRun, true);
  assert.equal(EXAMPLE_CONFIG.quaiAddress, '');
  assert.equal(EXAMPLE_CONFIG.poolFeePercent, 0);
  assert.equal(EXAMPLE_POOL_CONFIG.hathor, false);
  assert.equal(EXAMPLE_POOL_CONFIG.dryRun, true);
  assert.equal(EXAMPLE_POOL_CONFIG.poolAddress, '');
  assert.equal(EXAMPLE_POOL_CONFIG.poolFeePercent, 1);
  assert.ok(existsSync(join(root, 'QUICKSTART.md')));
  assert.ok(existsSync(join(root, 'start-hartii-miner.bat')));
  assert.ok(existsSync(join(root, 'scripts/install-windows.ps1')));
});

test('v0.8.0 init: validates Cyprus-1 address, normalizes lowercase, refuses Hartii test address', () => {
  const home = mkdtempSync(join(tmpdir(), 'hm-v080-init-'));
  const bad = runCli(['init', '--quai', DEFAULT_TEST_QUAI_ADDRESS], home);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /public test address/);

  const ok = runCli(['init', '--quai', VALID_USER_ADDR.toLowerCase(), '--allow', '192.168.1.0/24'], home);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  const written = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  assert.equal(written.quaiAddress, VALID_USER_ADDR);
  assert.equal(written.dryRun, true);
  assert.equal(written.hathor, false);
  assert.deepEqual(written.allow, ['192.168.1.0/24']);
});

test('v0.8.0 start guards: refuses live 0.0.0.0 without --allow and rejects out-of-range --pool-fee', () => {
  const home = mkdtempSync(join(tmpdir(), 'hm-v080-guard-'));
  const cfgPath = join(home, 'config.json');
  writeFileSync(cfgPath, JSON.stringify({ quaiAddress: VALID_USER_ADDR, dryRun: true, allow: [] }));

  const noAllow = runCli(['start', '--config', cfgPath, '--live', '--host', '0.0.0.0'], home);
  assert.equal(noAllow.status, 2);
  assert.match(noAllow.stderr, /Refusing to start LIVE on 0\.0\.0\.0 with no allowlist/);

  const badFee = runCli(['start', '--config', cfgPath, '--mode', 'pool', '--pool-address', VALID_USER_ADDR, '--pool-fee', '9'], home);
  assert.equal(badFee.status, 2);
  assert.match(badFee.stderr, /--pool-fee must be a number between 0 and 5/);
});

test('v0.8.0 proofs: formats copy-paste verification line and reports honestly when no proof exists', () => {
  const home = mkdtempSync(join(tmpdir(), 'hm-v080-proofs-'));
  const empty = runCli(['proofs'], home);
  assert.equal(empty.status, 0);
  assert.match(empty.stdout, /No mainnet accepted proof yet/);

  const line = formatProofLine({
    lane: 'sha',
    outcome: 'accepted',
    hash: '0x00abc123',
    status: 1,
    statusName: 'valid',
    links: ['https://quaiscan.io/block/0x00abc123'],
  });
  assert.equal(line, 'sha | 0x00abc123 | valid | https://quaiscan.io/block/0x00abc123');

  const pfile = join(home, 'proofs.jsonl');
  writeFileSync(pfile, JSON.stringify({ lane: 'sha', outcome: 'accepted', hash: '0x00abc123', status: 1, statusName: 'valid', links: ['https://quaiscan.io/block/0x00abc123'] }) + '\n');
  assert.equal(readProofEntries(pfile).length, 1);

  const filled = runCli(['proofs'], home);
  assert.equal(filled.status, 0);
  assert.match(filled.stdout, /sha \| 0x00abc123 \| valid \| https:\/\/quaiscan\.io\/block\/0x00abc123/);
});
