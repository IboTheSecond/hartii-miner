// Read-only: HTR balance of an address from the public Hathor explorer service.
import { DEFAULTS } from '../constants.mjs';

export async function htrBalance(address, { explorer = DEFAULTS.hathorExplorer, fetchImpl = globalThis.fetch } = {}) {
  const r = await fetchImpl(`${explorer}/address/balance?address=${encodeURIComponent(address)}&token=00`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`explorer HTTP ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`explorer: ${j.error}`);
  return { address, htr: (j.unlocked_balance + j.locked_balance) / 100, unlocked: j.unlocked_balance / 100, locked: j.locked_balance / 100, received: j.total_received / 100, transactions: j.transactions };
}
