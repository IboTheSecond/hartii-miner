#!/usr/bin/env node
// READ-ONLY payout list. Lists merge-mined Hathor blocks paid to Hartii's address, reads the miner tag
// ('hm1' + 20-byte Quai address) from each block's data field, and works out what each Quai address is owed
// (HATHOR_MINER_SHARE_PERCENT of the HTR its blocks found, converted to QUAI at the price read now).
// It never signs and never sends: the owner pays the list from his own wallet.
//   node scripts/hathor-payouts.mjs [--csv] [--address H...] [--share 10] [--since <unix>] [--pages 20]
import { fileURLToPath } from 'node:url';
import { DEFAULTS, HARTII_HATHOR_ADDRESS, HATHOR_MINER_SHARE_PERCENT } from '../src/constants.mjs';
import { parseTag } from '../src/hathor/client.mjs';

const getJson = async (f, url) => { const r = await f(url, { signal: AbortSignal.timeout(10_000) }); if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`); return r.json(); };

export async function listBlocks({ address, explorer, node, fetchImpl, since = 0, pages = 20 }) {
  const nodes = [].concat(node).map((u) => String(u || '').replace(/\/$/, '')).filter(Boolean);
  if (!nodes.length) throw new Error('no Hathor node URL configured');
  const fetchTx = async (txId) => {
    let lastErr;
    for (const base of nodes) {
      try {
        const res = await getJson(fetchImpl, `${base}/transaction?id=${txId}`);
        if (res?.tx) return res.tx;
        lastErr = new Error(`${base}/transaction?id=${txId} returned no tx`);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  };
  const out = []; let cursor = '';
  for (let p = 0; p < pages; p++) {
    const h = await getJson(fetchImpl, `${explorer}/address/history?address=${address}&token=00&limit=50${cursor}`);
    for (const e of h.history) {
      if (e.timestamp < since) return out;
      if (e.version !== 3) continue; // merge-mined blocks only
      const tx = await fetchTx(e.tx_id);
      const mine = (tx.outputs || []).filter((o) => o.decoded?.address === address && o.token_data === 0).reduce((a, o) => a + o.value, 0);
      if (!mine) continue;
      out.push({ id: e.tx_id, timestamp: e.timestamp, htr: mine / 100, tag: parseTag(Buffer.from(tx.data || '', 'base64')) });
    }
    if (!h.has_next || !h.history.length) break;
    const last = h.history[h.history.length - 1]; cursor = `&ts=${last.timestamp}&tx=${last.tx_id}`;
  }
  return out;
}

export async function prices(fetchImpl) {
  const j = await getJson(fetchImpl, 'https://api.coingecko.com/api/v3/simple/price?ids=hathor,quai-network&vs_currencies=usd');
  return { htrUsd: j.hathor.usd, quaiUsd: j['quai-network'].usd, source: 'coingecko simple/price (hathor, quai-network)', at: new Date().toISOString() };
}

export function computePayouts(blocks, px, sharePct = HATHOR_MINER_SHARE_PERCENT) {
  const by = new Map(); const untagged = [];
  for (const b of blocks) {
    if (!b.tag) { untagged.push(b); continue; }
    const r = by.get(b.tag) || { quaiAddress: b.tag, htrFound: 0, blocks: [] };
    r.htrFound += b.htr; r.blocks.push(b.id); by.set(b.tag, r);
  }
  const rows = [...by.values()].map((r) => {
    const htrOwed = r.htrFound * sharePct / 100;
    return { ...r, htrFound: +r.htrFound.toFixed(2), sharePercent: sharePct, htrOwed: +htrOwed.toFixed(4), quaiOwed: +(htrOwed * px.htrUsd / px.quaiUsd).toFixed(6) };
  });
  return { generatedAt: new Date().toISOString(), prices: px, sharePercent: sharePct, rows, untaggedBlocks: untagged.map((b) => ({ id: b.id, htr: b.htr })), note: 'Owner-signed: this list only reports. Nothing was sent.' };
}

export const toCsv = (p) => ['quai_address,htr_found,share_percent,htr_owed,quai_owed,htr_usd,quai_usd,price_time,block_ids',
  ...p.rows.map((r) => [r.quaiAddress, r.htrFound, r.sharePercent, r.htrOwed, r.quaiOwed, p.prices.htrUsd, p.prices.quaiUsd, p.prices.at, r.blocks.join(' ')].join(','))].join('\n');

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = Object.fromEntries(process.argv.slice(2).map((t, i, all) => (t.startsWith('--') ? [t.slice(2), all[i + 1]?.startsWith('--') || all[i + 1] === undefined ? true : all[i + 1]] : null)).filter(Boolean));
  const blocks = await listBlocks({ address: a.address || HARTII_HATHOR_ADDRESS, explorer: DEFAULTS.hathorExplorer, node: DEFAULTS.hathorNode, fetchImpl: fetch, since: Number(a.since || 0), pages: Number(a.pages || 20) });
  const p = computePayouts(blocks, await prices(fetch), Number(a.share || HATHOR_MINER_SHARE_PERCENT));
  console.log(a.csv ? toCsv(p) : JSON.stringify(p, null, 1));
}
