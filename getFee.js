// getFee.js
// -----------------------------------------------------------------------------
// Compute fee (USD) for a dApp from per-pool volume and Uniswap v3 fee param.
// - Fee param is Uniswap v3 integer (100 -> 0.01%, 3000 -> 0.30%, 10000 -> 1%)
// - Rows are config rows with { pool_address, fee } (as in your sheet)
// - Mirrors current runner logic: sum of (volume_usd * fee_fraction) per pool
// - Rounds USD to 2 decimals for reporting
// -----------------------------------------------------------------------------

/* =============================== Types ===================================== */
/**
 * @typedef {{ pool:`0x${string}`, volume_usd:number }} PoolVol
 * @typedef {{ pool_address:`0x${string}`, fee:number|string }} ConfigRow
 */

/* ============================== Utilities ================================= */
/** Round to 2 decimal places (financial display). */
const round2 = (v) => Math.round(Number(v) * 100) / 100;

/**
 * Convert Uniswap v3 fee param to fraction.
 * Examples:
 *   100    -> 0.0001  (0.01%)
 *   3000   -> 0.003   (0.30%)
 *   10000  -> 0.01    (1%)
 *
 * @param {number|string} feeParam
 * @returns {number} fraction in [0, 1]
 */
export function v3FeeToFraction(feeParam) {
  const n = Number(feeParam);
  if (!Number.isFinite(n) || n < 0) return 0;
  // Clamp for safety (upper guard; 1_000_000 == 100%)
  const clamped = Math.min(n, 1_000_000);
  return clamped / 1_000_000;
}

/* =============================== Public API =============================== */
/**
 * Compute dApp-wide fee from per-pool volume and config rows.
 * - Looks up per-pool volume by pool address (case-insensitive)
 * - Applies Uniswap v3 fee param conversion (v3FeeToFraction)
 * - Returns total and per-pool breakdown (all rounded to 2 decimals)
 *
 * @param {PoolVol[]} perPool   from getVolumeForDapp().per_pool
 * @param {ConfigRow[]} rows    config rows with { pool_address, fee }
 * @returns {{
 *   total_fee_usd:number,
 *   per_pool:Array<{
 *     pool:`0x${string}`,
 *     fee_param_v3:number,
 *     fee_fraction:number,
 *     volume_usd:number,
 *     fee_usd:number
 *   }>
 * }}
 */
export function getFeeForDapp(perPool, rows) {
  // Build volume index: { poolLower -> volume_usd }
  const volByPool = new Map(
    (perPool || []).map((p) => [
      String(p.pool).toLowerCase(),
      Number(p.volume_usd) || 0,
    ]),
  );

  const details = [];
  let total = 0;

  for (const r of rows || []) {
    const poolLower = String(r?.pool_address || "").toLowerCase();
    if (!poolLower) continue;

    const vol = volByPool.get(poolLower) ?? 0;
    const feeParam = Number(r?.fee) || 0; // e.g., 100 = 0.01%
    const feeFraction = v3FeeToFraction(feeParam); // -> 0.0001, 0.003, 0.01 ...
    const feeUsd = round2(vol * feeFraction);

    details.push({
      pool: r.pool_address,
      fee_param_v3: feeParam,
      fee_fraction: feeFraction,
      volume_usd: round2(vol),
      fee_usd: feeUsd,
    });

    total += feeUsd;
  }

  return { total_fee_usd: round2(total), per_pool: details };
}
