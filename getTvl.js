// getTvl.js
// -----------------------------------------------------------------------------
// Compute TVL (USD) for a pool or a dApp (sum of pools).
// Pricing policy:
//   manualPriceUsd (if present) > shared priceMap by coingeckoId > CoinGecko(API) > 0
//
// Notes:
//   - readReserves() is on-chain only (no USD logic).
//   - priceMap is built once in runner and passed in to avoid extra API calls.
//   - Fallback to single-ID CoinGecko call only when priceMap has no entry.
// -----------------------------------------------------------------------------

/* ================================= Imports ================================= */
import { readReserves } from "./services/readReserves.js";
import { getUsdByCoingeckoId } from "./services/priceService.js";

/* ================================== Types ================================== */
/**
 * @typedef {{ address:`0x${string}`, decimals?:number, coingeckoId?:string|null, manualPriceUsd?:number|null }} TokenIn
 * @typedef {{ pool:`0x${string}`, tokenA:TokenIn, tokenB:TokenIn }} PoolIn
 */

/* ================================= Utilities =============================== */
/** Round to 2 decimals for financial display. */
const round2 = (v) => Math.round(Number(v) * 100) / 100;

/**
 * Resolve USD price for TVL with:
 *   manual > shared priceMap > CoinGecko(API) > 0
 * - CoinGecko fallback is last resort (runner should supply priceMap).
 * @param {TokenIn} token
 * @param {Record<string, number>|undefined} priceMap
 * @returns {Promise<number>}
 */
async function resolveUsdPriceForTvl(token, priceMap) {
  const manual = Number(token?.manualPriceUsd);
  if (Number.isFinite(manual) && manual > 0) return manual;

  const id = (token?.coingeckoId ?? "").toString().trim().toLowerCase();
  if (id) {
    const fromMap = priceMap?.[id];
    if (Number(fromMap) > 0) return Number(fromMap);
    // Last resort (prefer priceMap supplied by runner to minimize API calls)
    return getUsdByCoingeckoId(id);
  }
  return 0;
}

/* ================================= Public API ============================== */
/**
 * TVL(USD) for a single pool (latest snapshot).
 * @param {PoolIn} args
 * @param {{ priceMap?: Record<string, number> }} [opt]
 * @returns {Promise<number>}
 */
export async function getTvlUsdForPool({ pool, tokenA, tokenB }, opt = {}) {
  const priceMap = opt.priceMap || {};

  const { amountA, amountB } = await readReserves({ pool, tokenA, tokenB });
  const [pxA, pxB] = await Promise.all([
    resolveUsdPriceForTvl(tokenA, priceMap),
    resolveUsdPriceForTvl(tokenB, priceMap),
  ]);

  return round2(amountA * pxA + amountB * pxB);
}

/**
 * TVL(USD) for the whole dApp (sum of pools).
 * @param {PoolIn[]} pools
 * @param {{ priceMap?: Record<string, number> }} [opt]
 * @returns {Promise<number>}
 */
export async function getTvlUsdForDapp(pools, opt = {}) {
  const vals = await Promise.all(pools.map((p) => getTvlUsdForPool(p, opt)));
  const sum = vals.reduce((a, b) => a + (Number(b) || 0), 0);
  return round2(sum);
}

/**
 * Map a config row (from your sheet) to PoolIn shape.
 * This is a pure mapper: no network calls, no validation side-effects.
 * @param {any} row
 * @returns {PoolIn}
 */
export function poolInputFromConfigRow(row) {
  return {
    pool: row.pool_address,
    tokenA: {
      address: row.tokenA_address,
      decimals:
        row.tokenA_decimals != null ? Number(row.tokenA_decimals) : undefined,
      coingeckoId: row.tokenA_coingecko_id || null,
      manualPriceUsd:
        row.tokenA_manual_price_usd != null
          ? Number(row.tokenA_manual_price_usd)
          : null,
    },
    tokenB: {
      address: row.tokenB_address,
      decimals:
        row.tokenB_decimals != null ? Number(row.tokenB_decimals) : undefined,
      coingeckoId: row.tokenB_coingecko_id || null,
      manualPriceUsd:
        row.tokenB_manual_price_usd != null
          ? Number(row.tokenB_manual_price_usd)
          : null,
    },
  };
}
