// Everything the owner decided in one place. Open source: nothing here is hidden from the user.

/** Hartii's Hathor payout address. Every client merge-mines Hathor to this one address (public, no keys here). */
export const HARTII_HATHOR_ADDRESS = 'HS7GBbGjgXMgkqZ9Jhb8deSfNkuiv1QuQK';

/** Share of the Hathor (HTR) a client's own hash finds that goes back to that client, paid in QUAI by Hartii. */
export const HATHOR_MINER_SHARE_PERCENT = 10;

/** Public Hartii treasury address, used only as the default test address. */
export const DEFAULT_TEST_QUAI_ADDRESS = '0x00606Ee2fF3A26B20213906a41aa8CAfCB251237';

export const DEFAULTS = {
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
  quaiPollMs: 400,
  hathorPollMs: 5000,
  hathorMaxStaleMs: 25_000,
  quaiWs: null,
  hathor: true,
  scrypt: true,
};

/** On-chain attribution tag in the Hathor block `data` field (max 100 bytes, BLOCK_DATA_MAX_SIZE): 'hm1' + 20-byte Quai address. */
export const TAG_PREFIX = Buffer.from('hm1');

export const BANNER_LINE = `Hathor merge-mined to Hartii; you earn ${HATHOR_MINER_SHARE_PERCENT}% of the Hathor your machines find, paid in QUAI.`;
