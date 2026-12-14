// Hathor public fullnode API (the same endpoints hathor-core's merged-mining coordinator uses):
//   GET  /v1a/get_block_template?capabilities=mergedmining&address=<addr>
//   POST /v1a/submit_block  {"hexdata": "<block hex>"}
import { DEFAULTS, TAG_PREFIX } from '../constants.mjs';
import { parseTemplate } from './block.mjs';
import { Upstream } from '../lib/upstream.mjs';
import { addressScript } from './address.mjs';

/** 'hm1' + the 20 address bytes of the miner's Quai payout address (23 bytes, well under BLOCK_DATA_MAX_SIZE = 100). */
export const quaiTag = (quaiAddress) => {
  const raw = Buffer.from(String(quaiAddress).replace(/^0x/i, ''), 'hex');
  if (raw.length !== 20) throw new Error('Quai address must be 20 bytes (0x + 40 hex)');
  return Buffer.concat([TAG_PREFIX, raw]);
};
export const parseTag = (data) => (data.length === 23 && data.subarray(0, 3).equals(TAG_PREFIX) ? '0x' + data.subarray(3).toString('hex') : null);

export class HathorClient {
  /** node: one URL or a list; templates fall back across the list, a block submit goes to the node that issued the template. */
  constructor({ node = DEFAULTS.hathorNode, fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) { Object.assign(this, { fetchImpl, timeoutMs }); this.up = new Upstream(node); this.node = this.up.list[0]; }

  /** Returns a parsed template whose `data` already holds the attribution tag (the miner may set data; the node says so). */
  async getTemplate({ address, tag }) {
    return this.up.run(async (node) => {
      const r = await this.fetchImpl(`${node}/get_block_template?capabilities=mergedmining&address=${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(this.timeoutMs) });
      if (!r.ok) throw new Error(`Hathor get_block_template HTTP ${r.status}`);
      const t = parseTemplate(await r.json());
      // The node chooses the reward script. A wrong or empty one would make every merged block pay someone else (or nobody): refuse it and try the next node.
      const want = addressScript(address);
      if (!want) throw new Error('Hathor payout address is not a valid mainnet address');
      if (!t.outputs.length || t.outputs.some((o) => !o.script.equals(want))) throw new Error(`Hathor node ${node} returned a template that does not pay ${address}: refused`);
      if (tag) { if (tag.length > 100) throw new Error('tag too long'); t.data = Buffer.from(tag); }
      return Object.defineProperty(t, 'endpoint', { value: node, enumerable: false });
    });
  }

  async submit(blockHex, endpoint = null) {
    const node = endpoint || this.up.preferred;
    const once = async () => {
      const r = await this.fetchImpl(`${node}/submit_block`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hexdata: blockHex }), signal: AbortSignal.timeout(this.timeoutMs) });
      const text = await r.text();
      if (!r.ok) throw new Error(`Hathor submit_block HTTP ${r.status}: ${text.slice(0, 200)}`);
      return JSON.parse(text).result;
    };
    try { return await once(); } catch (e) { await new Promise((r) => setTimeout(r, 100)); return once(); }
  }
}
