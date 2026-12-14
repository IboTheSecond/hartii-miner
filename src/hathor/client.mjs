// Hathor public fullnode API (the same endpoints hathor-core's merged-mining coordinator uses):
//   GET  /v1a/get_block_template?capabilities=mergedmining&address=<addr>
//   POST /v1a/submit_block  {"hexdata": "<block hex>"}
import { DEFAULTS, TAG_PREFIX } from '../constants.mjs';
import { parseTemplate } from './block.mjs';

/** 'hm1' + the 20 address bytes of the miner's Quai payout address (23 bytes, well under BLOCK_DATA_MAX_SIZE = 100). */
export const quaiTag = (quaiAddress) => {
  const raw = Buffer.from(String(quaiAddress).replace(/^0x/i, ''), 'hex');
  if (raw.length !== 20) throw new Error('Quai address must be 20 bytes (0x + 40 hex)');
  return Buffer.concat([TAG_PREFIX, raw]);
};
export const parseTag = (data) => (data.length === 23 && data.subarray(0, 3).equals(TAG_PREFIX) ? '0x' + data.subarray(3).toString('hex') : null);

export class HathorClient {
  constructor({ node = DEFAULTS.hathorNode, fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) { Object.assign(this, { node: node.replace(/\/$/, ''), fetchImpl, timeoutMs }); }

  /** Returns a parsed template whose `data` already holds the attribution tag (the miner may set data; the node says so). */
  async getTemplate({ address, tag }) {
    const u = `${this.node}/get_block_template?capabilities=mergedmining&address=${encodeURIComponent(address)}`;
    const r = await this.fetchImpl(u, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!r.ok) throw new Error(`Hathor get_block_template HTTP ${r.status}`);
    const t = parseTemplate(await r.json());
    if (tag) { if (tag.length > 100) throw new Error('tag too long'); t.data = Buffer.from(tag); }
    return t;
  }

  async submit(blockHex) {
    const r = await this.fetchImpl(`${this.node}/submit_block`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hexdata: blockHex }), signal: AbortSignal.timeout(this.timeoutMs) });
    const text = await r.text();
    if (!r.ok) throw new Error(`Hathor submit_block HTTP ${r.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text).result;
  }
}
