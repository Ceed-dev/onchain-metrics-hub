// services/sheets.js
// -----------------------------------------------------------------------------
// Minimal, robust Google Sheets I/O layer
// - Reads management/config sheets
// - Upserts hourly metrics row (timestamp_utc as primary key)
// - Header-safe writes (by column name), retry with backoff
//
// Notes:
//   * Authentication uses ADC (Application Default Credentials).
//   * This module is side-effect–free; callers control when reads/writes occur.
// -----------------------------------------------------------------------------

/* ================================= Imports ================================= */
import { google } from "googleapis";
import { ENV } from "../config.js";

/* =========================== Constants / Defaults ========================== */
/** Default headers for metrics sheet. */
export const METRICS_HEADERS = [
  "timestamp_utc",
  "tvl_usd",
  "volume_usd",
  "fee_usd",
  "uaw",
];

/** Exponential-backoff policy for transient errors (429 / 5xx). */
const RETRY = { maxRetries: 5, baseMs: 500 };

/** Kept for future batching needs (not used in current code). */
const DEFAULT_BATCH_SIZE = Number(ENV.BATCH_SIZE ?? 2000);

/** If true, write operations become no-ops (dry run). */
const DRY_RUN = String(ENV.DRY_RUN ?? "false").toLowerCase() === "true";

/* ================================ Public API =============================== */
/**
 * Initialize Google Sheets API client with ADC/Service Account.
 * @returns {Promise<import('googleapis').sheets_v4.Sheets>}
 */
export async function initSheets() {
  const auth = await google.auth.getClient({
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  return google.sheets({ version: "v4", auth });
}

/**
 * Fetch active management rows (status=active).
 * Returns a normalized shape for runner consumption.
 * @param {import('googleapis').sheets_v4.Sheets} sheets
 * @param {{ spreadsheetId: string, range?: string }} args
 * @returns {Promise<Array<Object>>}
 */
export async function fetchActiveManagementRows(
  sheets,
  { spreadsheetId, range = "Sheet1!A:Z" },
) {
  const { headers, rows } = await readAsObjects(sheets, spreadsheetId, range);
  if (!headers.length) return [];

  const active = rows.filter(
    (r) => (r.status ?? "").toString().toLowerCase() === "active",
  );

  return active.map((r) => ({
    status: r.status,
    dapp_name: r.dapp_name,
    chain_name: r.chain_name,
    root_folder_id: r.root_folder_id,
    config_sheet_id: r.config_sheet_id,
    metrics_sheet_id: r.metrics_sheet_id,
    notes_url: r.notes_url,
    memo: r.memo,
  }));
}

/**
 * Fetch active pools from config sheet (status=active).
 * Static settings only (no cursor in MVP).
 * @param {import('googleapis').sheets_v4.Sheets} sheets
 * @param {{ spreadsheetId: string, range?: string }} args
 * @returns {Promise<Array<Object>>}
 */
export async function fetchActivePools(
  sheets,
  { spreadsheetId, range = "Sheet1!A:Z" },
) {
  const { rows } = await readAsObjects(sheets, spreadsheetId, range);
  const active = rows.filter(
    (r) => (r.status ?? "").toString().toLowerCase() === "active",
  );
  const n = (v) => (v === "" || v == null ? null : Number(v));

  return active.map((r) => ({
    status: r.status,
    chain: r.chain,
    pool_address: r.pool_address,
    tokenA_symbol: r.tokenA_symbol,
    tokenA_address: r.tokenA_address,
    tokenA_decimals: n(r.tokenA_decimals),
    tokenA_coingecko_id: r.tokenA_coingecko_id,
    tokenA_manual_price_usd: n(r.tokenA_manual_price_usd),
    tokenB_symbol: r.tokenB_symbol,
    tokenB_address: r.tokenB_address,
    tokenB_decimals: n(r.tokenB_decimals),
    tokenB_coingecko_id: r.tokenB_coingecko_id,
    tokenB_manual_price_usd: n(r.tokenB_manual_price_usd),
    // Accept both "Fee" and "fee" column headers
    fee: n(r.Fee ?? r.fee),
  }));
}

/**
 * Check whether a metrics row for the given timestamp exists.
 * Looks up the "timestamp_utc" column (assumed col A) of the first sheet.
 * @param {import('googleapis').sheets_v4.Sheets} sheets
 * @param {{ spreadsheetId: string, sheetName?: string, timestampUtc: string }} args
 * @returns {Promise<boolean>}
 */
export async function existsMetricsTimestamp(
  sheets,
  { spreadsheetId, sheetName, timestampUtc },
) {
  const tab = sheetName || (await getFirstSheetName(sheets, spreadsheetId));
  // Read only first column (faster)
  const res = await withRetry(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${tab}!A:A`,
    }),
  );
  const col = res.data.values ?? [];
  for (let i = 0; i < col.length; i++) {
    const v = (col[i]?.[0] ?? "").toString();
    if (v === timestampUtc) return true;
  }
  return false;
}

/**
 * Upsert a single metrics row (timestamp_utc as primary key).
 * Ensures headers, then append or update the matching row.
 * @param {import('googleapis').sheets_v4.Sheets} sheets
 * @param {{
 *   spreadsheetId: string,
 *   sheetName?: string,
 *   headers?: string[],
 *   row: { timestamp_utc: string, tvl_usd: number, volume_usd: number, fee_usd: number, uaw: number }
 * }} args
 * @returns {Promise<{ inserted: boolean, updated: boolean }>}
 */
export async function upsertMetricsRow(
  sheets,
  { spreadsheetId, sheetName, headers = METRICS_HEADERS, row },
) {
  if (!/Z$/.test(row.timestamp_utc)) {
    throw new Error(
      `timestamp_utc must be an ISO string with 'Z' (UTC). Got: ${row.timestamp_utc}`,
    );
  }

  const tab = sheetName || (await getFirstSheetName(sheets, spreadsheetId));
  const { currentHeaders } = await ensureHeaders(
    sheets,
    spreadsheetId,
    tab,
    headers,
  );

  // Find existing row index by timestamp_utc (1-based index)
  const existingRowNumber = await findRowByTimestamp(
    sheets,
    spreadsheetId,
    tab,
    row.timestamp_utc,
  );

  const line = toValuesForHeaders(currentHeaders, row);

  if (DRY_RUN) {
    console.log(
      `[DRY_RUN] upsertMetricsRow ${existingRowNumber ? "UPDATE" : "INSERT"} ts=${row.timestamp_utc}`,
    );
    return { inserted: !existingRowNumber, updated: !!existingRowNumber };
  }

  if (!existingRowNumber) {
    // Append at end
    await appendRows(sheets, spreadsheetId, `${tab}!A:Z`, [line]);
    return { inserted: true, updated: false };
  } else {
    // Update existing row (overwrite exact header width)
    const lastCol = columnLetter(currentHeaders.length);
    const range = `${tab}!A${existingRowNumber}:${lastCol}${existingRowNumber}`;
    await updateRows(sheets, spreadsheetId, range, [line]);
    return { inserted: false, updated: true };
  }
}

/**
 * Convert now -> hour window (t-1h, t] and tEnd ISO (UTC).
 * We FLOOR to the hour (e.g., 08:25 → tEnd=08:00:00Z).
 * @param {Date} [now]
 * @returns {{ tStartUtcIso: string, tEndUtcIso: string }}
 */
export function toHourWindow(now = new Date()) {
  const tEnd = new Date(now);
  tEnd.setUTCMinutes(0, 0, 0); // floor to the hour
  const tStart = new Date(tEnd.getTime() - 60 * 60 * 1000);
  return { tStartUtcIso: tStart.toISOString(), tEndUtcIso: tEnd.toISOString() };
}

/* ============================== Low-level helpers ========================= */
/**
 * Read a range and map rows into objects using the header row.
 * @returns {Promise<{ headers: string[], rows: Array<Object> }>}
 */
export async function readAsObjects(sheets, spreadsheetId, range) {
  const res = await withRetry(() =>
    sheets.spreadsheets.values.get({ spreadsheetId, range }),
  );
  const values = res.data.values ?? [];
  if (!values.length) return { headers: [], rows: [] };

  const headers = (values[0] ?? []).map((h) => (h ?? "").toString().trim());
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i] ?? [];
    const obj = {};
    headers.forEach((h, idx) => (obj[h] = row[idx] ?? ""));
    rows.push(obj);
  }
  return { headers, rows };
}

/**
 * Read a range and return { headers, values }.
 * The first row is considered headers if present.
 * @returns {Promise<{ headers: string[], body: string[][] }>}
 */
export async function readRange(sheets, spreadsheetId, range) {
  const res = await withRetry(() =>
    sheets.spreadsheets.values.get({ spreadsheetId, range }),
  );
  const vals = res.data.values ?? [];
  if (!vals.length) return { headers: [], body: [] };
  const headers = (vals[0] ?? []).map((v) => (v ?? "").toString().trim());
  const body = vals.slice(1);
  return { headers, body };
}

/**
 * Append rows (2D array) to given range (e.g., "Sheet1!A:Z").
 */
export async function appendRows(sheets, spreadsheetId, range, values) {
  await withRetry(() =>
    sheets.spreadsheets.values.append({
      spreadsheetId,
      range,
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values },
    }),
  );
}

/**
 * Update rows (2D array) to given range (size must match).
 */
export async function updateRows(sheets, spreadsheetId, range, values) {
  await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range,
      valueInputOption: "RAW",
      requestBody: { values },
    }),
  );
}

/**
 * Ensure headers exist on the first row of the given sheet tab.
 * If none, writes desired headers. If some exist, appends missing ones.
 * @returns {Promise<{ ensured: boolean, currentHeaders: string[] }>}
 */
export async function ensureHeaders(
  sheets,
  spreadsheetId,
  sheetName,
  desiredHeaders,
) {
  const range = `${sheetName}!A1:${columnLetter(desiredHeaders.length)}1`;
  const res = await withRetry(() =>
    sheets.spreadsheets.values.get({ spreadsheetId, range }),
  );
  let currentHeaders = (res.data.values?.[0] ?? []).map((v) =>
    (v ?? "").toString().trim(),
  );

  if (!currentHeaders.length) {
    if (DRY_RUN) {
      console.log(`[DRY_RUN] ensureHeaders -> would write:`, desiredHeaders);
      return { ensured: true, currentHeaders: desiredHeaders.slice() };
    }
    await updateRows(sheets, spreadsheetId, range, [desiredHeaders]);
    return { ensured: true, currentHeaders: desiredHeaders.slice() };
  }

  const missing = desiredHeaders.filter((h) => !currentHeaders.includes(h));
  if (missing.length) {
    currentHeaders = [...currentHeaders, ...missing];
    const end = columnLetter(currentHeaders.length);
    if (!DRY_RUN) {
      await updateRows(sheets, spreadsheetId, `${sheetName}!A1:${end}1`, [
        currentHeaders,
      ]);
    } else {
      console.log(`[DRY_RUN] ensureHeaders -> would append:`, missing);
    }
    return { ensured: true, currentHeaders };
  }

  return { ensured: false, currentHeaders };
}

/**
 * Get first sheet (tab) name from spreadsheet.
 * @returns {Promise<string>}
 */
export async function getFirstSheetName(sheets, spreadsheetId) {
  const res = await withRetry(() =>
    sheets.spreadsheets.get({ spreadsheetId, includeGridData: false }),
  );
  const title = res.data.sheets?.[0]?.properties?.title;
  if (!title) throw new Error("No sheet/tab found in spreadsheet.");
  return title;
}

/**
 * Find row number (1-based) by timestamp_utc in column A.
 * Returns null if not found. Row 1 is header; data rows start from 2.
 * @returns {Promise<number|null>}
 */
async function findRowByTimestamp(sheets, spreadsheetId, sheetName, ts) {
  const res = await withRetry(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetName}!A:A`,
    }),
  );
  const col = res.data.values ?? [];
  for (let i = 0; i < col.length; i++) {
    const v = (col[i]?.[0] ?? "").toString();
    if (v === ts) return i + 1; // 1-based
  }
  return null;
}

/* ================================= Utilities =============================== */
/**
 * Map an object to a row array according to headers order. Missing keys -> "".
 * @param {string[]} headers
 * @param {Record<string, any>} obj
 * @returns {string[]}
 */
function toValuesForHeaders(headers, obj) {
  return headers.map((h) => {
    const v = obj[h];
    if (v == null) return "";
    if (typeof v === "number" && !Number.isFinite(v)) return "";
    return v;
  });
}

/**
 * Column index -> Excel-like letter (1 -> A).
 * @param {number} n
 * @returns {string}
 */
function columnLetter(n) {
  let s = "";
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - m) / 26);
  }
  return s || "A";
}

/**
 * Generic exponential backoff retry helper for Google API calls.
 * Retries on 429 and 5xx, otherwise rethrows.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withRetry(fn) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (e) {
      attempt++;
      const status = e?.code || e?.response?.status;
      const retriable =
        status === 429 || (status >= 500 && status < 600) || e?.errors;
      if (!retriable || attempt > RETRY.maxRetries) {
        console.error(`[sheets.retry] giving up after ${attempt} attempts`, e);
        throw e;
      }
      const delay = RETRY.baseMs * Math.pow(2, attempt - 1);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}
