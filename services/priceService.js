// services/priceService.js
// -----------------------------------------------------------------------------
// Minimal USD price fetcher using CoinGecko "simple/price" endpoint.
// - No API key required (public endpoint).
// - Single responsibility: resolve USD price(s) from CoinGecko ID(s).
// - Soft-fail: returns 0 on any error (network, 429/5xx, unknown ID).
// - Uses native fetch (Node.js >= 18). No caching (keep it tiny).
//
// Usage (examples):
//   const usd = await getUsdByCoingeckoId("usd-coin");            // -> 1
//   const map = await getUsdByCoingeckoIds(["weth", "wrapped-hype"]);
//
// Env (optional):
//   PRICE_API_BASE_URL   default: https://api.coingecko.com/api/v3
//   PRICE_HTTP_TIMEOUT_MS default: 8000
// -----------------------------------------------------------------------------

/* ============================== Imports =================================== */
import { ENV } from "../config.js";
import { apiMetrics } from "./apiMetrics.js";

/* ============================== Constants ================================= */
const BASE_URL = ENV.PRICE_API_BASE_URL ?? "https://api.coingecko.com/api/v3";
const TIMEOUT_MS = Number(ENV.PRICE_HTTP_TIMEOUT_MS ?? 8000);

/* ============================== Utilities ================================= */
/**
 * Fetch JSON with a simple timeout (AbortController).
 * Keeps implementation dependency-free and small.
 * @param {string} url
 * @param {number} [timeoutMs]
 * @returns {Promise<any>}
 * @throws Error on non-2xx HTTP status or abort
 */
async function fetchJsonWithTimeout(url, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      // Keep logs compact; callers soft-fail to 0.
      const msg = `HTTP ${res.status} ${res.statusText}`;
      throw new Error(msg);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Normalize a CoinGecko ID: trim + lowercase. */
function normId(v) {
  return String(v || "")
    .trim()
    .toLowerCase();
}

/* =============================== Public API =============================== */
/**
 * Return USD price for a single CoinGecko coin ID.
 * - Case-insensitive ID
 * - Returns 0 on errors or unknown IDs
 *
 * @param {string} coingeckoId
 * @returns {Promise<number>}
 */
export async function getUsdByCoingeckoId(coingeckoId) {
  apiMetrics.coingecko.single++; // metrics (single call)
  const id = normId(coingeckoId);
  if (!id) return 0;

  const url = `${BASE_URL}/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=usd`;

  try {
    const data = await fetchJsonWithTimeout(url);
    const price = Number(data?.[id]?.usd);
    return Number.isFinite(price) && price > 0 ? price : 0;
  } catch (e) {
    // Soft-fail: let callers proceed with 0 (MVP tolerance).
    console.warn(`[priceService] failed for id=${id}: ${e?.message ?? e}`);
    return 0;
  }
}

/**
 * Return a map of USD prices for multiple CoinGecko IDs (batch).
 * - Deduplicates and normalizes IDs
 * - Unknown/failed IDs resolve to 0
 *
 * @param {string[]} ids
 * @returns {Promise<Record<string, number>>} // { id: usd }
 */
export async function getUsdByCoingeckoIds(ids) {
  apiMetrics.coingecko.batch++; // metrics (batch call)

  const list = Array.from(new Set((ids || []).map(normId).filter(Boolean)));
  if (list.length === 0) return {};

  const url = `${BASE_URL}/simple/price?ids=${encodeURIComponent(list.join(","))}&vs_currencies=usd`;

  try {
    const data = await fetchJsonWithTimeout(url);
    const out = {};
    for (const id of list) {
      const v = Number(data?.[id]?.usd);
      out[id] = Number.isFinite(v) && v > 0 ? v : 0;
      if (out[id] === 0) console.warn(`[priceService] price=0 for id="${id}"`);
    }
    return out;
  } catch (e) {
    console.warn(`[priceService] batch failed: ${e?.message || e}`);
    // On failure return zeros; callers may still rely on manual prices.
    return Object.fromEntries(list.map((id) => [id, 0]));
  }
}
