// Live profitability estimator for Hartii Miner (read-only, zero dependencies; sends nothing about the user).
// Reads live Quai SOAP templates (SHA-256, Scrypt, KawPoW), the Hathor merge-mining template, Rootstock (RSK) fees and BTC/BCH/LTC/DOGE baselines.
// Everything here is an ESTIMATE from public numbers. In particular: no lock bonus is computed (the public RPC cannot select one, see README),
// and the stale-loss figure is a model of detection lag, not a measurement.
import { DEFAULTS, HARTII_HATHOR_ADDRESS, DEFAULT_TEST_QUAI_ADDRESS, HATHOR_MINER_SHARE_PERCENT } from './constants.mjs';

export const QUAI_BLOCK_TIME_SEC = 5.76;
export const targetToHashes = (hexTarget) => Number((1n << 256n) * 1_000_000n / BigInt('0x' + hexTarget)) / 1e6;

/**
 * MODEL, not a measurement: the share of a Quai block time between a new block existing and this miner hearing about it (poll interval / 2 + RPC round trip,
 * or about half the round trip with a websocket). It is an upper bound for lost hashing: work on the previous Quai template stays valid for a few blocks
 * (WorkSharesInclusionDepth, go-quai params/protocol_params.go, code-read), so the real loss is lower. Nothing here has been measured on hardware.
 */
export function estimateStaleLossPct({ pollMs = 400, rttMs = 150, wsEnabled = false } = {}) {
  const detectMs = wsEnabled ? Math.min(40, rttMs / 2) : pollMs / 2 + rttMs;
  return Math.min(60, +((detectMs / 1000 / QUAI_BLOCK_TIME_SEC) * 100).toFixed(2));
}

export function computeProfitSummary({
  shaTHs = 100,
  scryptGHs = 10,
  kawpowMHs = 100,
  quaiUsd = 0,
  htrUsd = 0,
  btcUsd = 0,
  bchUsd = 0,
  ltcUsd = 0,
  dogeUsd = 0,
  quaiWorkshareReward = 6.7,
  quaiRewardSource = 'assumed default',
  shaTarget = null,
  scryptTarget = null,
  kawpowTarget = null,
  hathorWeight = null,
  hathorRewardHtr = 8,
  hathorSharePct = HATHOR_MINER_SHARE_PERCENT, // 100 when mining Hathor to your own address (hathorPayout: own)
  rskDiffHashes = null,
  rskAvgFeeRbtc = 0,
  btcDiff = null,
  bchDiff = null,
  ltcDiff = null,
  dogeDiff = null,
  pollMs = DEFAULTS.quaiPollMs,
  rttMs = 150,
  wsEnabled = false,
} = {}) {
  const day = 86400;
  const staleNow = estimateStaleLossPct({ pollMs, rttMs, wsEnabled });
  const staleWs = estimateStaleLossPct({ pollMs, rttMs: 20, wsEnabled: true });

  const laneCalc = (hashrateHs, targetHex) => {
    if (!targetHex) return null;
    const hashesPerHit = targetToHashes(targetHex);
    const hitsPerDay = (hashrateHs * day) / hashesPerHit;
    const quaiPerDay = hitsPerDay * quaiWorkshareReward;
    const usdPerDay = quaiPerDay * quaiUsd;
    return {
      hashesPerHit,
      hitsPerDay: +hitsPerDay.toFixed(4),
      quaiPerDay: +quaiPerDay.toFixed(3),
      usdPerDay: +usdPerDay.toFixed(4),
    };
  };

  const quaiSha = laneCalc(shaTHs * 1e12, shaTarget);
  const quaiScrypt = laneCalc(scryptGHs * 1e9, scryptTarget);
  const quaiKawpow = laneCalc(kawpowMHs * 1e6, kawpowTarget);

  const hathor = hathorWeight
    ? (() => {
        const blocksPerDay = (shaTHs * 1e12 * day) / (2 ** hathorWeight);
        const foundHtrPerDay = blocksPerDay * hathorRewardHtr; // what your hash finds
        const htrPerDay = foundHtrPerDay * hathorSharePct / 100; // what you keep (10% in hartii mode, paid in QUAI by Hartii)
        const usdPerDay = htrPerDay * htrUsd;
        return {
          weight: +hathorWeight.toFixed(2),
          sharePct: hathorSharePct,
          foundHtrPerDay: +foundHtrPerDay.toFixed(6),
          htrPerDay: +htrPerDay.toFixed(6),
          usdPerDay: +usdPerDay.toFixed(6),
          pctOfQuaiSha: quaiSha?.usdPerDay ? +((usdPerDay / quaiSha.usdPerDay) * 100).toFixed(4) : null,
        };
      })()
    : null;

  const rsk = rskDiffHashes
    ? (() => {
        const blocksPerDay = (shaTHs * 1e12 * day) / rskDiffHashes;
        const usdPerDay = blocksPerDay * rskAvgFeeRbtc * btcUsd;
        return {
          estFeeRbtc: +rskAvgFeeRbtc.toFixed(8),
          usdPerDay: +usdPerDay.toFixed(6),
          pctOfQuaiSha: quaiSha?.usdPerDay ? +((usdPerDay / quaiSha.usdPerDay) * 100).toFixed(4) : null,
        };
      })()
    : null;

  const baselines = {
    btcUsdPerDay: btcDiff && btcUsd ? +((((shaTHs * 1e12 * day) / (btcDiff * 2 ** 32)) * 3.125 * btcUsd)).toFixed(4) : null,
    bchUsdPerDay: bchDiff && bchUsd ? +((((shaTHs * 1e12 * day) / (bchDiff * 2 ** 32)) * 3.125 * bchUsd)).toFixed(4) : null,
    ltcUsdPerDay: ltcDiff && ltcUsd ? +((((scryptGHs * 1e9 * day) / (ltcDiff * 2 ** 32)) * 6.25 * ltcUsd)).toFixed(4) : null,
    dogeUsdPerDay: dogeDiff && dogeUsd ? +((((scryptGHs * 1e9 * day) / (dogeDiff * 2 ** 32)) * 10000 * dogeUsd)).toFixed(4) : null,
  };

  return {
    assumptions: { shaTHs, scryptGHs, kawpowMHs, quaiWorkshareReward, quaiRewardSource, hathorSharePct, quaiUsd, htrUsd, btcUsd },
    lanes: { quaiSha, quaiScrypt, quaiKawpow, hathor, rsk },
    baselines,
    staleModel: {
      detectionLagPct: staleNow,
      withLocalNodeWsPct: staleWs,
      note: 'modelled upper bound (detection lag / block time), not measured on hardware',
    },
    note: 'Estimates from live templates and public spot prices. No lock bonus is included (the public RPC cannot choose one). Workshare payouts vary; nothing here is a guaranteed return.',
  };
}

export async function fetchLiveProfit({
  quaiRpc = DEFAULTS.quaiRpc,
  hathorNode = DEFAULTS.hathorNode,
  hathorSharePct = HATHOR_MINER_SHARE_PERCENT,
  shaTHs = 100,
  scryptGHs = 10,
  kawpowMHs = 100,
  pollMs = DEFAULTS.quaiPollMs,
  fetchImpl = globalThis.fetch,
} = {}) {
  const getJson = async (u, o) => {
    const r = await fetchImpl(u, { ...o, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`${u} HTTP ${r.status}`);
    return r.json();
  };
  const rpc = (u, m, p) => getJson(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }) });

  const htrNodes = [].concat(hathorNode || DEFAULTS.hathorNode).map((u) => String(u).replace(/\/$/, ''));
  const fetchHathor = async () => {
    let last;
    for (const n of htrNodes) {
      try { return await getJson(`${n}/get_block_template?capabilities=mergedmining&address=${HARTII_HATHOR_ADDRESS}`); }
      catch (e) { last = e; }
    }
    throw last;
  };
  let quaiRttMs = 150;
  const timedQuai = async (fn) => { const s = Date.now(); const r = await fn(); quaiRttMs = Math.min(2000, Date.now() - s); return r; };
  const [shaR, scrR, kpR, blkR, htrR, pxR, btcR, ltcR, dogeR, rskR] = await Promise.allSettled([
    timedQuai(() => rpc(quaiRpc, 'quai_getBlockTemplate', [{ rules: ['sha'], coinbase: DEFAULT_TEST_QUAI_ADDRESS }])),
    rpc(quaiRpc, 'quai_getBlockTemplate', [{ rules: ['scrypt'], coinbase: DEFAULT_TEST_QUAI_ADDRESS }]),
    rpc(quaiRpc, 'quai_getBlockTemplate', [{ rules: ['kawpow'], coinbase: DEFAULT_TEST_QUAI_ADDRESS }]),
    rpc(quaiRpc, 'quai_getBlockByNumber', ['latest', true]),
    fetchHathor(),
    getJson('https://api.coingecko.com/api/v3/simple/price?ids=quai-network,hathor,bitcoin,bitcoin-cash,litecoin,dogecoin&vs_currencies=usd'),
    getJson('https://api.blockchain.info/stats'),
    getJson('https://api.blockchair.com/litecoin/stats'),
    getJson('https://api.blockchair.com/dogecoin/stats'),
    rpc('https://public-node.rsk.co', 'eth_getBlockByNumber', ['latest', false]),
  ]);
  const rttMs = quaiRttMs;

  const px = pxR.status === 'fulfilled' ? pxR.value : {};
  const blk = blkR.status === 'fulfilled' ? blkR.value?.result : null;
  const wsRewards = (blk?.outboundEtxs || []).filter((e) => e.etxType === '0x1').map((e) => Number(BigInt(e.value)) / 1e18).filter((v) => v > 0);
  const quaiWorkshareReward = wsRewards.length ? Math.max(...wsRewards) : 6.7;
  const quaiRewardSource = wsRewards.length ? 'read from the latest block (largest type-1 ETX, unverified heuristic)' : 'assumed default, the latest block could not be read';
  const htr = htrR.status === 'fulfilled' ? htrR.value : null;
  const rsk = rskR.status === 'fulfilled' ? rskR.value?.result : null;

  return computeProfitSummary({
    shaTHs, scryptGHs, kawpowMHs, pollMs, rttMs,
    quaiUsd: px['quai-network']?.usd ?? 0,
    htrUsd: px.hathor?.usd ?? 0,
    btcUsd: px.bitcoin?.usd ?? btcR.value?.market_price_usd ?? 0,
    bchUsd: px['bitcoin-cash']?.usd ?? 0,
    ltcUsd: px.litecoin?.usd ?? 0,
    dogeUsd: px.dogecoin?.usd ?? 0,
    quaiWorkshareReward, quaiRewardSource, hathorSharePct,
    shaTarget: shaR.status === 'fulfilled' ? shaR.value?.result?.target : null,
    scryptTarget: scrR.status === 'fulfilled' ? scrR.value?.result?.target : null,
    kawpowTarget: kpR.status === 'fulfilled' ? kpR.value?.result?.target : null,
    hathorWeight: htr?.weight ?? null,
    hathorRewardHtr: htr?.outputs ? htr.outputs.reduce((a, o) => a + o.value, 0) / 100 : 8,
    rskDiffHashes: rsk?.difficulty ? Number(BigInt(rsk.difficulty)) : null,
    rskAvgFeeRbtc: rsk?.gasUsed && rsk?.minimumGasPrice ? (Number(BigInt(rsk.gasUsed)) * Number(BigInt(rsk.minimumGasPrice))) / 1e18 : 0,
    btcDiff: btcR.status === 'fulfilled' ? btcR.value?.difficulty : null,
    ltcDiff: ltcR.status === 'fulfilled' ? ltcR.value?.data?.difficulty : null,
    dogeDiff: dogeR.status === 'fulfilled' ? dogeR.value?.data?.difficulty : null,
  });
}

export function renderProfitTable(p) {
  const a = p.assumptions, l = p.lanes, b = p.baselines, s = p.staleModel;
  const lines = [
    `Hartii Miner: live profitability estimate (QUAI $${a.quaiUsd.toFixed(5)}, HTR $${a.htrUsd.toFixed(5)}, BTC $${a.btcUsd}). Estimates only, never a promise.`,
    `  QUAI per workshare: ${a.quaiWorkshareReward} (${a.quaiRewardSource})`,
    `  SHA-256 @ ${a.shaTHs} TH/s:`,
    `    Quai SOAP:         ${l.quaiSha ? `${l.quaiSha.hitsPerDay} hits/d | ${l.quaiSha.quaiPerDay} QUAI/d | $${l.quaiSha.usdPerDay.toFixed(3)}/d` : 'n/a'}`,
    `    BTC baseline:      ${b.btcUsdPerDay != null ? `$${b.btcUsdPerDay.toFixed(3)}/d` : 'n/a'}`,
    `    + Hathor merge:    ${l.hathor ? `finds ${l.hathor.foundHtrPerDay} HTR/d; YOUR ${l.hathor.sharePct}% = ${l.hathor.htrPerDay} HTR/d | $${l.hathor.usdPerDay.toFixed(5)}/d (+${l.hathor.pctOfQuaiSha ?? 0}%)` : 'n/a'}`,
    `    + RSK (alt 41B):   ${l.rsk ? `$${l.rsk.usdPerDay.toFixed(5)}/d (+${l.rsk.pctOfQuaiSha ?? 0}%), not implemented in this client` : 'n/a'}`,
    `  Scrypt @ ${a.scryptGHs} GH/s:`,
    `    Quai SOAP:         ${l.quaiScrypt ? `${l.quaiScrypt.hitsPerDay} hits/d | ${l.quaiScrypt.quaiPerDay} QUAI/d | $${l.quaiScrypt.usdPerDay.toFixed(3)}/d` : 'n/a'}`,
    `    LTC+DOGE baseline: ${b.ltcUsdPerDay != null && b.dogeUsdPerDay != null ? `$${(b.ltcUsdPerDay + b.dogeUsdPerDay).toFixed(3)}/d (LTC $${b.ltcUsdPerDay.toFixed(3)} + DOGE $${b.dogeUsdPerDay.toFixed(3)})` : 'n/a'}`,
    `  KawPoW @ ${a.kawpowMHs} MH/s:`,
    `    Quai SOAP:         ${l.quaiKawpow ? `${l.quaiKawpow.hitsPerDay} hits/d | ${l.quaiKawpow.quaiPerDay} QUAI/d | $${l.quaiKawpow.usdPerDay.toFixed(3)}/d` : 'n/a'}`,
    '  Lock bonus: not available through the public RPC, so none is counted.',
    `  Template lag (${s.note}): ~${s.detectionLagPct}% of a block time; ~${s.withLocalNodeWsPct}% with a local node and --ws`,
  ];
  return lines.join('\n');
}
