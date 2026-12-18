import { readFileSync } from 'node:fs';

// Everything the owner decided in one place. Open source: nothing here is hidden from the user.

/** The version of this package (package.json is the single place it is written). */
export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** Hartii's Hathor payout address. Every client merge-mines Hathor to this one address (public, no keys here). */
export const HARTII_HATHOR_ADDRESS = 'HG4Frrn5xoZw93d3ZRoB6rfKnaqJoEiKz1';

/** Share of the Hathor (HTR) a client's own hash finds that goes back to that client, paid in QUAI by Hartii. */
export const HATHOR_MINER_SHARE_PERCENT = 10;

/** Public Hartii treasury address, used only as the default test address. */
export const DEFAULT_TEST_QUAI_ADDRESS = '0x00606Ee2fF3A26B20213906a41aa8CAfCB251237';

/** Pool mode only: the share of every reward the pool operator keeps, in percent. Recorded in every round, so payouts can be recomputed by anyone holding the ledger. */
export const POOL_FEE_PERCENT = 1;

export const DEFAULTS = {
  mode: 'solo',                 // 'solo' = template coinbase is your address; 'pool' = coinbase is the pool address, rounds are recorded
  pplnsWindowWorkshares: 2,     // PPLNS window N, in workshare equivalents (see src/pool/accounting.mjs)
  statusHost: '127.0.0.1',
  statusPort: null,             // pool mode defaults to 3380
  cleanJobsOn: null,            // null = the existing rule (clean only when the donor prevhash changes; 'quairoot' = cleanOnQuaiRoot); pool mode: 'height'
  minJobIntervalMs: 2500,       // 'height' policy: at most one non-clean job per this many ms inside one Quai block
  maxJobHeightLag: 2,           // pool mode: a job more than this many Quai heights behind the newest is stale (go-quai WorkShareDistance)
  quaiRpc: 'https://rpc.quai.network/cyprus1',
  hathorNode: ['https://node1.mainnet.hathor.network/v1a', 'https://node2.mainnet.hathor.network/v1a'],
  hathorExplorer: 'https://explorer-service.mainnet.hathor.network',
  port: 3333,
  scryptPort: 3334,
  kawpowPort: 3335,
  kawpowStartDifficulty: 0.05,
  kawpow: true,
  host: '0.0.0.0',
  startDifficulty: 1024,
  scryptStartDifficulty: 32768,
  scryptMinDifficulty: 16,
  quaiPollMs: 400,
  hathorPollMs: 5000,
  hathorMaxStaleMs: 25_000,
  quaiWs: null,
  hathor: false,                // off by default until a real mainnet acceptance proves zero leak; opt in with --hathor or hathor: true
  scrypt: true,
  hashgatePass: false,          // opt-in HashGate local Hardware Pass bridge on 127.0.0.1:8402
  hashgatePort: 8402,
};

/** On-chain attribution tag in the Hathor block `data` field (max 100 bytes, BLOCK_DATA_MAX_SIZE): 'hm1' + 20-byte Quai address. */
export const TAG_PREFIX = Buffer.from('hm1');

export const BANNER_LINE = `Hathor merge-mined to Hartii; you earn ${HATHOR_MINER_SHARE_PERCENT}% of the Hathor your machines find, paid in QUAI.`;
