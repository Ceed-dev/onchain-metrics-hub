#!/usr/bin/env node
/**
 * Smoke test for services/sheets.js
 * - Reads management (active rows)
 * - Reads config (active pools)
 * - Upserts ONE hourly metrics row with dummy values
 * - Default is DRY-RUN (no write). Use --write to actually write.
 *
 * USAGE:
 *   node scripts/test-sheets.mjs --management=<SHEET_ID> [--write] [--tend=2025-09-09T09:00:00Z] [--first]
 *
 * EXAMPLES:
 *   # Dry-run (no write), auto-detect tEnd=floor(now to hour)
 *   node scripts/test-sheets.mjs --management=1J0B...gid
 *
 *   # Actually write a row (upsert) for the current hour window
 *   node scripts/test-sheets.mjs --management=1J0B...gid --write
 *
 *   # Fix the time window end explicitly
 *   node scripts/test-sheets.mjs --management=1J0B...gid --tend=2025-09-09T09:00:00Z --write
 */

import { ENV } from "../config.js";

function parseArgs(argv) {
  const out = { flags: new Set(), kv: {} };
  for (const a of argv) {
    if (a.startsWith("--")) {
      const body = a.slice(2);
      const eq = body.indexOf("=");
      if (eq === -1) out.flags.add(body);
      else out.kv[body.slice(0, eq)] = body.slice(eq + 1);
    }
  }
  return out;
}

// --- Parse CLI args & set DRY_RUN before importing sheets.js ---
const args = parseArgs(process.argv.slice(2));
const MANAGEMENT_SHEET_ID = args.kv.management || ENV.MANAGEMENT_SHEET_ID;

if (!MANAGEMENT_SHEET_ID) {
  console.error(
    "Error: --management=<SHEET_ID> or env MANAGEMENT_SHEET_ID is required.",
  );
  process.exit(1);
}

// Default DRY_RUN=true; override with --write
ENV.DRY_RUN = args.flags.has("write") ? "false" : "true";

// Dynamic import AFTER setting env so sheets.js picks up DRY_RUN
const {
  initSheets,
  fetchActiveManagementRows,
  fetchActivePools,
  upsertMetricsRow,
  existsMetricsTimestamp,
  toHourWindow,
  METRICS_HEADERS,
} = await import("../services/sheets.js");

// --- Helpers ---------------------------------------------------
const rnd = (min, max) => Math.random() * (max - min) + min;
const irnd = (min, max) => Math.floor(rnd(min, max + 1));

function resolveHourWindow(tEndOpt) {
  if (tEndOpt) {
    // Use explicit tEnd (ISO) and compute tStart=tEnd-1h
    const tEnd = new Date(tEndOpt);
    if (isNaN(tEnd.getTime()))
      throw new Error(`Invalid --tend ISO: ${tEndOpt}`);
    const floor = new Date(tEnd);
    floor.setUTCMinutes(0, 0, 0);
    const tStart = new Date(floor.getTime() - 60 * 60 * 1000);
    return {
      tStartUtcIso: tStart.toISOString(),
      tEndUtcIso: floor.toISOString(),
    };
  }
  // Default: floor(now to hour)
  return toHourWindow(new Date());
}

// --- Main ------------------------------------------------------
const sheets = await initSheets();

console.log("== Smoke Test: sheets.js ==");
console.log("DRY_RUN:", ENV.DRY_RUN);
console.log("MANAGEMENT_SHEET_ID:", MANAGEMENT_SHEET_ID);

const jobs = await fetchActiveManagementRows(sheets, {
  spreadsheetId: MANAGEMENT_SHEET_ID,
  range: "Sheet1!A:Z",
});

if (!jobs.length) {
  console.log("No active rows in management. Nothing to do.");
  process.exit(0);
}

console.log(`Active jobs: ${jobs.length}`);
if (args.flags.has("first") && jobs.length > 1) {
  console.log("Using only the first job due to --first flag.");
  jobs.splice(1);
}

const { tStartUtcIso, tEndUtcIso } = resolveHourWindow(args.kv.tend);
console.log(`Window: (t-1h, t] = (${tStartUtcIso}, ${tEndUtcIso}]`);

let jobIdx = 0;
for (const job of jobs) {
  jobIdx++;
  console.log(
    `\n-- Job #${jobIdx}: ${job.dapp_name || "(no name)"} on ${job.chain_name || "(chain?)"} --`,
  );
  console.log("config_sheet_id :", job.config_sheet_id);
  console.log("metrics_sheet_id:", job.metrics_sheet_id);

  // 1) Read config (active pools)
  const pools = await fetchActivePools(sheets, {
    spreadsheetId: job.config_sheet_id,
    range: "Sheet1!A:Z",
  });
  console.log(`active pools: ${pools.length}`);
  if (pools.length) {
    console.log("first pool sample:", {
      pool_address: pools[0].pool_address,
      tokenA: { sym: pools[0].tokenA_symbol, dec: pools[0].tokenA_decimals },
      tokenB: { sym: pools[0].tokenB_symbol, dec: pools[0].tokenB_decimals },
      fee_bps: pools[0].fee,
    });
  }

  // 2) Compose dummy metrics (no real on-chain compute)
  //    You can tweak ranges freely. This is only to exercise upsert.
  const volume_usd = Number(rnd(1_000, 10_000).toFixed(2));
  const feeRate = 0.003; // pretend 0.3%
  const fee_usd = Number((volume_usd * feeRate).toFixed(2));
  const tvl_usd = Number(rnd(50_000, 500_000).toFixed(2));
  const uaw = irnd(1, 200);

  const row = {
    timestamp_utc: tEndUtcIso,
    tvl_usd,
    volume_usd,
    fee_usd,
    uaw,
  };

  console.log("dummy row =>", row);

  // 3) Check existence then upsert
  const exists = await existsMetricsTimestamp(sheets, {
    spreadsheetId: job.metrics_sheet_id,
    timestampUtc: tEndUtcIso,
  });
  console.log(`exists(timestamp=${tEndUtcIso})?`, exists);

  const res = await upsertMetricsRow(sheets, {
    spreadsheetId: job.metrics_sheet_id,
    headers: METRICS_HEADERS,
    row,
  });

  console.log(`upsert result:`, res);
}

console.log("\n== Done ==");
