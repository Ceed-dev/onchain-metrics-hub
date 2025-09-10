// config.js
// -----------------------------------------------------------------------------
// Single source of truth for runtime settings.
// - Local: loaded from .env via dotenv
// - Prod : injected as environment variables / secrets on Cloud Run
//
// NOTE:
//   * Only ALCHEMY_URL and MANAGEMENT_SHEET_ID are required.
//   * Optional vars are just pass-throughs; modules have their own defaults.
// -----------------------------------------------------------------------------

import "dotenv/config";

/**
 * Read a required env var or fail fast with a clear message.
 * @param {string} name
 * @returns {string}
 */
function required(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

/**
 * Minimal config bag.
 * - Required: ALCHEMY_URL, MANAGEMENT_SHEET_ID
 * - Optional: simply exposed as-is (modules apply defaults/fallbacks)
 */
export const ENV = Object.freeze({
  // ===== Required =====
  /** Alchemy RPC endpoint (used by on-chain readers) */
  ALCHEMY_URL: required("ALCHEMY_URL"),
  /** Google Sheets "management" spreadsheet ID (NOT the full URL) */
  MANAGEMENT_SHEET_ID: required("MANAGEMENT_SHEET_ID"),

  // ===== Optional (modules have defaults) =====
  /** CoinGecko base URL (priceService) */
  PRICE_API_BASE_URL: process.env.PRICE_API_BASE_URL?.trim(),
  /** HTTP timeout (ms) for price fetch (priceService) */
  PRICE_HTTP_TIMEOUT_MS: process.env.PRICE_HTTP_TIMEOUT_MS?.trim(),
  /** Dry-run flag for Sheets writes ("true"/"false") */
  DRY_RUN: process.env.DRY_RUN?.trim(),
  /** Optional batch size hint (not required) */
  BATCH_SIZE: process.env.BATCH_SIZE?.trim(),
});
