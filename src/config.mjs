import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { DEFAULTS, POOL_FEE_PERCENT } from './constants.mjs';

export const homeDir = () => process.env.HARTII_MINER_HOME || join(homedir(), '.hartii-miner');
export const configPath = () => join(homeDir(), 'config.json');
export const proofsPath = () => join(homeDir(), 'proofs.jsonl');
export const guardPath = () => join(homeDir(), 'guard.json');
export const statusPath = () => join(homeDir(), 'status.json');
export const hashgatePassPath = () => join(homeDir(), 'hashgate-pass.json');

export const EXAMPLE_CONFIG = {
  quaiAddress: '', // YOUR Cyprus-1 address (0x00...). Empty on purpose: the miner refuses to start until you set it, so nothing mines to someone else's address by default
  quaiRpc: DEFAULTS.quaiRpc,
  hathorNode: DEFAULTS.hathorNode,
  port: DEFAULTS.port,
  scryptPort: DEFAULTS.scryptPort,
  kawpowPort: DEFAULTS.kawpowPort,
  startDifficulty: DEFAULTS.startDifficulty,
  scryptStartDifficulty: DEFAULTS.scryptStartDifficulty,
  dryRun: true, // Safe first-run default: verifies stratum + ASIC shares without submitting. Pass --live or set dryRun: false once your worker shows accepted shares
  allow: [], // Set your LAN CIDR (e.g. ["192.168.1.0/24"]) before going live on 0.0.0.0
  hathor: false, // Off by default until an on-chain block proves zero leak. Opt in with --hathor or hathor: true
  scrypt: true,
  kawpow: true,
  hathorPayout: 'own', // 'own' (with hathorAddress: "H...") or 'hartii' (pooled, 10% paid in QUAI)
  poolFeePercent: 0, // 0% in solo mode; pool mode defaults to 1%
  goal: null,
  nodeLockByte: 0, // lock byte the work really carries. 0 with the public RPC (it builds lock-0 work). Set 1-3 ONLY if quaiRpc is your own go-quai node started with --node.coinbase-lockup 1-3
};

/** `init --pool`: poolAddress is empty on purpose. A pool whose coinbase is a forgotten placeholder would hand every miner's rewards to someone else. */
export const EXAMPLE_POOL_CONFIG = (() => { const { quaiAddress, hathorPayout, ...rest } = EXAMPLE_CONFIG; return { ...rest, mode: 'pool', poolAddress: '', poolFeePercent: POOL_FEE_PERCENT, pplnsWindowWorkshares: DEFAULTS.pplnsWindowWorkshares, statusPort: 3380, dryRun: true, hathor: false, kawpow: false, quaiRpc: [DEFAULTS.quaiRpc], allow: [] }; })();

export function loadConfig(path = configPath()) {
  if (!existsSync(path)) return {};
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch (e) { throw new Error(`cannot read ${path}: ${e.message}`); }
}
export function writeConfig(cfg, path = configPath()) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(cfg, null, 2) + '\n'); }
export const isQuaiAddress = (a) => /^0x00[0-7][0-9a-fA-F]{37}$/.test(a || ''); // shape only; use checkQuaiAddress (address.mjs) for the checksum
