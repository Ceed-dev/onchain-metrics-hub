// getVolume.js
// -----------------------------------------------------------------------------
// Compute 1h volume (USD) per pool, then aggregate for a dApp.
// Pricing policy (per token):
//   manualPriceUsd (if present) > shared priceMap[coingeckoId] > CoinGecko(API) > 0
//
// Notes:
//   - This file only resolves token USD prices and calls services/readVolume.js.
//   - readVolume() itself never calls price APIs (pure on-chain logs).
//   - priceMap is expected to be prepared once in runner to minimize API calls.
// -----------------------------------------------------------------------------

/* ================================= Imports ================================= */
import { readVolume } from "./services/readVolume.js";
import { getUsdByCoingeckoId } from "./services/priceService.js";

/* ================================== Types ================================== */
/**
 * @typedef {{ address:`0x${string}`, decimals?:number, coingeckoId?:string|null, manualPriceUsd?:number|null }} TokenIn
 * @typedef {{ pool:`0x${string}`, tokenA:TokenIn, tokenB:TokenIn }} PoolIn
 */

/* ================================ Utilities ================================ */
/** Round to 2 decimals for financial display. */
const round2 = (v) => Math.round(Number(v) * 100) / 100;

/**
 * Resolve USD price for a token according to policy:
 *   manualPriceUsd > shared priceMap > CoinGecko(API) > 0
 * - CoinGecko fallback is last resort (prefer priceMap for lower API usage).
 * @param {TokenIn} token
 * @param {Record<string, number>|undefined} priceMap
 * @returns {Promise<number>}
 */
async function resolveUsdPrice(token, priceMap) {
  const manual = Number(token?.manualPriceUsd);
  if (Number.isFinite(manual) && manual > 0) return manual;

  const id = (token?.coingeckoId ?? "").toString().trim().toLowerCase();
  if (id) {
    // Prefer shared priceMap (populated once in runner)
    const fromMap = priceMap?.[id];
    if (Number(fromMap) > 0) return Number(fromMap);
    // Last resort: single CoinGecko call (kept for robustness)
    return getUsdByCoingeckoId(id);
  }
  return 0;
}

/**
 * Build the tokens array passed to readVolume():
 *   [{ address, decimals, priceUsd }, ...]
 * @param {TokenIn} tokenA
 * @param {TokenIn} tokenB
 * @param {Record<string, number>|undefined} priceMap
 */
async function buildVolumeTokens(tokenA, tokenB, priceMap) {
  const [pxA, pxB] = await Promise.all([
    resolveUsdPrice(tokenA, priceMap),
    resolveUsdPrice(tokenB, priceMap),
  ]);
  return [
    {
      address: tokenA.address,
      decimals: Number(tokenA.decimals ?? 18),
      priceUsd: Number(pxA) || 0,
    },
    {
      address: tokenB.address,
      decimals: Number(tokenB.decimals ?? 18),
      priceUsd: Number(pxB) || 0,
    },
  ];
}

/* ================================= Public API ============================== */
/**
 * Compute 1h volume (USD) for a single pool.
 * Returns readVolume() result as-is (includes txCount / breakdown / diagnostics).
 *
 * @param {PoolIn} poolIn
 * @param {{ windowMinutes?: number, priceMap?: Record<string, number> }} [opt]
 */
export async function getVolumeForPool(poolIn, opt = {}) {
  const tokens = await buildVolumeTokens(
    poolIn.tokenA,
    poolIn.tokenB,
    opt.priceMap,
  );
  const windowMinutes = Number(opt.windowMinutes ?? 60);
  return readVolume({ pool: poolIn.pool, tokens, windowMinutes });
}

/**
 * Compute 1h volume (USD) for a dApp (sum of pools).
 * Returns total + per-pool details (can be reused to compute fees).
 *
 * @param {PoolIn[]} pools
 * @param {{ windowMinutes?: number, priceMap?: Record<string, number> }} [opt]
 * @returns {Promise<{ total_volume_usd:number, per_pool: Array<{
 *   timestamp:string,
 *   pool:`0x${string}`,
 *   window:{start_iso:string,end_iso:string,minutes:number},
 *   txCount:number,
 *   volume_usd:number,
 *   token_breakdown: Record<string,{in_usd:number,out_usd:number}>
 * }>}>>}
 */
export async function getVolumeForDapp(pools, opt = {}) {
  const results = await Promise.all(pools.map((p) => getVolumeForPool(p, opt)));
  const total = round2(
    results.reduce((a, r) => a + (Number(r?.volume_usd) || 0), 0),
  );
  return { total_volume_usd: total, per_pool: results };
}
