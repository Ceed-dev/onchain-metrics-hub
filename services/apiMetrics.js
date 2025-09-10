// services/apiMetrics.js
// -----------------------------------------------------------------------------
// Lightweight API usage metrics for Alchemy (RPC), CoinGecko, and Google Sheets.
// - installApiMetrics(): Wraps global fetch once to auto-count requests
// - setMetricsContext(dappKey): Adds per-dApp counters for the current scope
// - noteSheetsRead()/noteSheetsWrite(): Manually increment Sheets read/write
// - printApiMetrics(): Dumps totals and per-dApp breakdown
//
// NOTE:
//   * This module never changes program behavior; it only counts calls.
//   * We intentionally keep it dependency-free and side-effect–minimal.
//   * The fetch wrapper relies on ENV.* to detect target services by URL.
// -----------------------------------------------------------------------------

import { ENV } from "../config.js";

/* =============================================================================
 * State (public)
 * ========================================================================== */
/**
 * Global metrics bag. Per-run, in-memory only.
 * Mutated via helper functions below. Safe to import and read anywhere.
 */
export const apiMetrics = {
  rpc: { total: 0, getLogs: 0, getBlock: 0, getBlockNumber: 0, other: 0 },
  coingecko: { total: 0, single: 0, batch: 0, 429: 0 },
  sheets: { total: 0, reads: 0, writes: 0 },
  /** Per-dApp breakdown: { [dappKey]: { rpc:{}, coingecko:{}, sheets:{} } } */
  byDapp: {},
};

/* =============================================================================
 * Private context & helpers (not exported)
 * ========================================================================== */

/** Current per-dApp attribution key (null means "global only"). */
const _ctx = { dapp: null };

/** Ensure per-dApp buckets exist. */
function _ensureDapp(key) {
  if (!apiMetrics.byDapp[key]) {
    apiMetrics.byDapp[key] = {
      rpc: { total: 0, getLogs: 0, getBlock: 0, getBlockNumber: 0, other: 0 },
      coingecko: { total: 0, single: 0, batch: 0, 429: 0 },
      sheets: { total: 0, reads: 0, writes: 0 },
    };
  }
}

/**
 * Increment a counter both in totals and (if set) the current dApp scope.
 * @param {"rpc"|"coingecko"|"sheets"} group
 * @param {string} field
 * @param {number} [n=1]
 */
function _inc(group, field, n = 1) {
  apiMetrics[group][field] += n;
  if (_ctx.dapp) {
    _ensureDapp(_ctx.dapp);
    apiMetrics.byDapp[_ctx.dapp][group][field] += n;
  }
}

/* =============================================================================
 * Public API
 * ========================================================================== */

/**
 * Set the attribution key for subsequent counters (per-dApp breakdown).
 * Pass null/undefined to stop attributing to any dApp.
 * @param {string|null|undefined} dappKey
 */
export function setMetricsContext(dappKey) {
  _ctx.dapp = dappKey || null;
}

/**
 * Install a global fetch wrapper to auto-count RPC / CoinGecko / Sheets calls.
 * Idempotent: calling multiple times is safe (no double-wrapping).
 *
 * Detection:
 *  - RPC  : URL startsWith(ENV.ALCHEMY_URL)
 *  - CG   : URL startsWith(PRICE_API_BASE_URL) or contains "api.coingecko.com"
 *  - Sheets: URL contains "sheets.googleapis.com" or "googleapis.com"
 *
 * RPC method split (best-effort):
 *  - eth_getLogs / eth_getBlockByNumber / eth_(get)BlockNumber / other
 *
 * @param {{ rpcBase?: string, cgBase?: string }} [opt]
 */
export function installApiMetrics({
  rpcBase = ENV.ALCHEMY_URL || "",
  cgBase = ENV.PRICE_API_BASE_URL || "https://api.coingecko.com/api/v3",
} = {}) {
  if (globalThis.__apiMetricsInstalled) return;

  const origFetch = globalThis.fetch;

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url || "";

    // Pre-flight classification (best-effort, cheap)
    try {
      if (rpcBase && url.startsWith(rpcBase)) {
        _inc("rpc", "total");
        const body = init?.body;
        if (typeof body === "string") {
          try {
            const parsed = JSON.parse(body);
            const method =
              parsed?.method ||
              (Array.isArray(parsed) ? parsed[0]?.method : null);
            if (method === "eth_getLogs") _inc("rpc", "getLogs");
            else if (method === "eth_getBlockByNumber") _inc("rpc", "getBlock");
            else if (
              method === "eth_blockNumber" ||
              method === "eth_getBlockNumber"
            )
              _inc("rpc", "getBlockNumber");
            else _inc("rpc", "other");
          } catch {
            _inc("rpc", "other");
          }
        } else {
          _inc("rpc", "other");
        }
      } else if (url.startsWith(cgBase) || url.includes("api.coingecko.com")) {
        _inc("coingecko", "total");
      } else if (
        url.includes("sheets.googleapis.com") ||
        url.includes("googleapis.com")
      ) {
        _inc("sheets", "total");
      }
    } catch {
      // Never throw from metrics layer
    }

    const res = await origFetch(input, init);

    // Track 429 specifically for CoinGecko (for rate-limit visibility)
    try {
      if (
        (url.startsWith(cgBase) || url.includes("api.coingecko.com")) &&
        res?.status === 429
      ) {
        _inc("coingecko", "429");
      }
    } catch {
      // Silent
    }

    return res;
  };

  globalThis.__apiMetricsInstalled = true;
}

/**
 * Sheets read counter (fetch wrapper can't distinguish read vs write).
 * Call exactly once per logical read operation.
 * @param {number} [n=1]
 */
export function noteSheetsRead(n = 1) {
  _inc("sheets", "reads", n);
}

/**
 * Sheets write counter (fetch wrapper can't distinguish read vs write).
 * Call exactly once per logical write operation.
 * @param {number} [n=1]
 */
export function noteSheetsWrite(n = 1) {
  _inc("sheets", "writes", n);
}

/**
 * Print a compact usage summary (totals and per-dApp breakdown).
 * @param {string} [title="API usage summary"]
 */
export function printApiMetrics(title = "API usage summary") {
  const pretty = (x) => JSON.stringify(x, null, 2);
  console.log(`\n== ${title} ==`);
  console.log("[RPC/Alchemy]", pretty(apiMetrics.rpc));
  console.log("[CoinGecko]", pretty(apiMetrics.coingecko));
  console.log("[Sheets]", pretty(apiMetrics.sheets));

  const keys = Object.keys(apiMetrics.byDapp);
  if (keys.length) {
    console.log("\n-- by dApp --");
    for (const k of keys) console.log(`  [${k}]`, pretty(apiMetrics.byDapp[k]));
  }
}
