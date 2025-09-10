// runner.js
// -----------------------------------------------------------------------------
// Orchestrates the full workflow per dApp:
//   1) Read active jobs from management sheet
//   2) For each dApp:
//      - Read active pools from config sheet
//      - Build a shared CoinGecko priceMap (manual > priceMap > API fallback)
//      - Compute TVL (per pool + total)
//      - Compute Volume (per pool + total, last 1h)
//      - Compute Fee (Uniswap v3 fee param → fraction, sum per pool)
//      - Compute UAW (dApp-wide unique counterparties, last 1h)
//      - Upsert metrics row (timestamp_utc = hour end, UTC)
//      - Update management.updated_at (now, UTC)
//   3) Print API usage summary (total + per dApp)
//
// Notes:
//   - No behavior changes from the current implementation.
//   - API call accounting is done via services/apiMetrics.js (fetch wrapper).
// -----------------------------------------------------------------------------

/* ================================= Imports ================================= */
import { ENV } from "./config.js";
import {
  initSheets,
  fetchActiveManagementRows,
  fetchActivePools,
  upsertMetricsRow,
  toHourWindow,
  readAsObjects,
  updateRows,
} from "./services/sheets.js";
import {
  getTvlUsdForPool,
  getTvlUsdForDapp,
  poolInputFromConfigRow,
} from "./getTvl.js";
import { getVolumeForDapp } from "./getVolume.js";
import { getFeeForDapp } from "./getFee.js";
import { getUawForDapp } from "./getUaw.js";
import { getUsdByCoingeckoIds } from "./services/priceService.js";

// API metrics (fetch wrapper & manual counters)
import {
  installApiMetrics,
  setMetricsContext,
  noteSheetsRead,
  noteSheetsWrite,
  printApiMetrics,
} from "./services/apiMetrics.js";

/* ================================ Helpers ================================== */
const short = (a) => (a ? `${a.slice(0, 6)}...${a.slice(-4)}` : "");
const fmtUSD = (n) =>
  isFinite(n)
    ? `$${Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })}`
    : "$0";

/** Column number (1-based) → Excel-like letter (A1 reference) */
const colLetter = (n) => {
  let s = "";
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - m) / 26);
  }
  return s || "A";
};

/* ================================== Main =================================== */
// Wrap fetch to count RPC / CoinGecko / Sheets calls automatically
installApiMetrics();

const sheets = await initSheets();

console.log("== runner (TVL + Volume + Fee + UAW) ==");
console.log("MANAGEMENT_SHEET_ID:", ENV.MANAGEMENT_SHEET_ID);

// Read management sheet (active jobs)
noteSheetsRead();
const jobs = await fetchActiveManagementRows(sheets, {
  spreadsheetId: ENV.MANAGEMENT_SHEET_ID,
  range: "Sheet1!A:Z",
});

if (!jobs.length) {
  console.log("No active jobs in management. Exit.");
  printApiMetrics("API calls this run");
  process.exit(0);
}

let idx = 0;
for (const job of jobs) {
  idx++;

  // dApp-scoped API metrics context (for per-dApp breakdown)
  const dappKey = job.dapp_name || job.config_sheet_id || `dapp#${idx}`;
  setMetricsContext(dappKey);

  console.log(`\n-- Dapp #${idx}: ${job.dapp_name || "(no name)"} --`);
  console.log("config_sheet_id :", job.config_sheet_id);
  console.log("metrics_sheet_id:", job.metrics_sheet_id || "(not used here)");

  // 1) config → active pools
  noteSheetsRead();
  const rows = await fetchActivePools(sheets, {
    spreadsheetId: job.config_sheet_id,
    range: "Sheet1!A:Z",
  });
  console.log(`active pools: ${rows.length}`);
  if (!rows.length) {
    console.log("Skip (no active pools).");
    continue;
  }

  // 2) config rows → PoolIn[]
  const pools = rows.map(poolInputFromConfigRow);

  // 2.5) Build shared priceMap once per dApp (manual prices are excluded)
  const ids = [];
  for (const p of pools) {
    const aId = (p.tokenA.coingeckoId ?? "").toString().trim().toLowerCase();
    const bId = (p.tokenB.coingeckoId ?? "").toString().trim().toLowerCase();
    if (!Number(p.tokenA.manualPriceUsd) && aId) ids.push(aId);
    if (!Number(p.tokenB.manualPriceUsd) && bId) ids.push(bId);
  }
  const priceMap = await getUsdByCoingeckoIds(ids); // { id: usd, ... }
  console.log("[DEBUG] priceMap:", JSON.stringify(priceMap, null, 2));

  // 3) TVL — per pool + total
  const tvls = await Promise.all(
    pools.map((p) => getTvlUsdForPool(p, { priceMap })),
  );
  tvls.forEach((v, i) =>
    console.log(`  TVL  ${short(pools[i].pool)} -> ${fmtUSD(v)}`),
  );
  const tvl_usd = await getTvlUsdForDapp(pools, { priceMap });
  console.log(`TOTAL TVL(USD): ${fmtUSD(tvl_usd)}`);

  // 4) Volume — per pool + total (1h window)
  const { total_volume_usd, per_pool } = await getVolumeForDapp(pools, {
    priceMap,
  });
  per_pool.forEach((v) =>
    console.log(
      `  VOL  ${short(v.pool)} -> ${fmtUSD(v.volume_usd)} (tx=${v.txCount})`,
    ),
  );
  console.log(`TOTAL VOLUME(USD): ${fmtUSD(total_volume_usd)}`);

  // 5) Fee — per pool (volume * v3 fee fraction), sum
  const fee = getFeeForDapp(per_pool, rows);
  fee.per_pool.forEach((x) =>
    console.log(
      `  FEE  ${short(x.pool)} -> $${x.fee_usd.toLocaleString()} (${x.fee_param_v3} v3)`,
    ),
  );
  console.log(`TOTAL FEE(USD):    ${fmtUSD(fee.total_fee_usd)}`);

  // 6) UAW — dApp-wide (last 1h)
  const uaw = await getUawForDapp(pools, { windowMinutes: 60 });
  console.log(`UAW(1h): ${uaw}`);

  // 7) Upsert to metrics sheet (timestamp_utc = hour end, UTC "HH:00:00Z")
  const { tEndUtcIso } = toHourWindow(new Date());
  const row = {
    timestamp_utc: tEndUtcIso,
    tvl_usd: Math.round(Number(tvl_usd) * 100) / 100,
    volume_usd: Math.round(Number(total_volume_usd) * 100) / 100,
    fee_usd: Math.round(Number(fee.total_fee_usd) * 100) / 100,
    uaw: Number(uaw) || 0,
  };

  if (job.metrics_sheet_id) {
    await upsertMetricsRow(sheets, {
      spreadsheetId: job.metrics_sheet_id,
      sheetName: "Sheet1",
      row,
    });
    noteSheetsWrite(); // 1 write
    console.log(
      `→ metrics upserted @ ${job.metrics_sheet_id} ts=${row.timestamp_utc}`,
    );
  } else {
    console.warn("metrics_sheet_id not set; skip metrics write.");
  }

  // 8) Update management.updated_at (now, UTC) for this dApp row
  try {
    noteSheetsRead();
    const { headers, rows: mgmtRows } = await readAsObjects(
      sheets,
      ENV.MANAGEMENT_SHEET_ID,
      "Sheet1!A:Z",
    );
    const rowIdx = mgmtRows.findIndex(
      (r) => String(r.config_sheet_id) === String(job.config_sheet_id),
    );
    if (rowIdx >= 0) {
      const headerIdx = headers.findIndex((h) => h === "updated_at");
      if (headerIdx >= 0) {
        const excelCol = colLetter(headerIdx + 1); // 1-based
        const a1 = `Sheet1!${excelCol}${rowIdx + 2}:${excelCol}${rowIdx + 2}`; // +2 for header row
        await updateRows(sheets, ENV.MANAGEMENT_SHEET_ID, a1, [
          [new Date().toISOString()],
        ]);
        noteSheetsWrite();
        console.log("→ management.updated_at updated");
      } else {
        console.warn("management sheet: 'updated_at' column not found.");
      }
    } else {
      console.warn(
        "management sheet: row not found for config_sheet_id:",
        job.config_sheet_id,
      );
    }
  } catch (e) {
    console.warn("failed to update management.updated_at:", e?.message || e);
  }
}

// Final API usage summary (total + per dApp)
printApiMetrics("API calls this run");

console.log("\n== Done ==");
