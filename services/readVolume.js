// services/readVolume.js
// -----------------------------------------------------------------------------
// Purpose
//   Compute last-1h "swap-like" USD volume for AMM pools using ERC-20
//   Transfer logs (pool address as sink/source).
//
// Assumptions
//   - All tokens in config are real ERC-20 contracts (wrapped when native).
//   - USD pricing + decimals are injected by the caller (no price API here).
//
// Robustness
//   - Strict time window using block timestamps (not only block span).
//   - Try single-shot eth_getLogs; fallback to chunked queries on provider limits.
//   - Single-sided pricing supported per tx:
//       * MIN(IN, OUT) when both sides are priced
//       * MAX(IN, OUT) when only one side is priced (lower-bound estimate)
//   - Optional strict timestamp filtering is skipped automatically when
//     block timestamp lookups get too heavy or time out.
//
// Observability
//   - Prints missing price tokens, log counts, chunking info.
//   - Diagnostics field returns getLogs span, log count, strictTime flag, etc.
// -----------------------------------------------------------------------------

/* ================================= Imports ================================= */
import {
  createPublicClient,
  http,
  decodeEventLog,
  parseAbiItem,
  formatUnits,
} from "viem";
import { ENV } from "../config.js";

/* ============================ RPC Client (fixed) =========================== */
// Use a slightly longer timeout (20s) to tolerate chunked scans.
const client = createPublicClient({
  transport: http(ENV.ALCHEMY_URL, { timeout: 20_000 }),
});

/* ======================== ERC-20 Transfer Event ABI ======================= */
const EVT_TRANSFER = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)",
);

/* ================================== Utils ================================= */
/** Round to d decimals (default: 2). */
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
/** Round to 4 decimals (for per-token breakdown). */
const round4 = (n) => round(n, 4);

/** Tiny sleep helper for retries. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Retry wrapper (linear backoff: delay * (i + 1)).
 * Used for getBlock bursts when strict timestamp filter is enabled.
 */
async function withRetry(fn, retries = 3, delay = 400) {
  let err;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (e) {
      err = e;
      await sleep(delay * (i + 1));
    }
  }
  throw err;
}

/** Build a lowercase error text from a viem error (for heuristics). */
function errorText(e) {
  const parts = [];
  if (e?.shortMessage) parts.push(String(e.shortMessage));
  if (e?.message) parts.push(String(e.message));
  if (e?.details) parts.push(String(e.details));
  if (Array.isArray(e?.metaMessages)) parts.push(e.metaMessages.join(" | "));
  if (e?.cause?.details) parts.push(String(e.cause.details));
  if (Array.isArray(e?.cause?.metaMessages))
    parts.push(e.cause.metaMessages.join(" | "));
  return parts.join(" | ").toLowerCase();
}

/**
 * Estimate fromBlock to cover a time window (sec), using recent avg sec/block.
 * Adds a safety multiplier to ensure the window is fully covered.
 */
async function estimateFromBlock(toBlock, windowSec, safety = 1.6) {
  const back = 100n; // sample window to estimate sec/block
  const ref = toBlock > back ? toBlock - back : 0n;
  const [bTo, bRef] = await Promise.all([
    client.getBlock({ blockNumber: toBlock }),
    client.getBlock({ blockNumber: ref }),
  ]);

  const dt = Number(bTo.timestamp - bRef.timestamp) || 1;
  const db = Number(toBlock - ref) || 1;
  const secPerBlock = Math.max(dt / db, 1);

  let from = toBlock - BigInt(Math.ceil((windowSec / secPerBlock) * safety));
  if (from < 0n) from = 0n;

  return { fromBlock: from, tEnd: bTo.timestamp };
}

/**
 * Chunked getLogs over [fromBlock, toBlock] with max span per chunk.
 * Keeps memory usage and provider-side limits under control.
 */
async function getLogsChunked(addresses, fromBlock, toBlock, maxSpan) {
  const out = [];
  let start = fromBlock;
  const step = BigInt(maxSpan);
  let chunks = 0;

  while (start <= toBlock) {
    let end = start + step;
    if (end > toBlock) end = toBlock;

    const part = await client.getLogs({
      address: addresses,
      fromBlock: start,
      toBlock: end,
      event: EVT_TRANSFER, // ensures topic[0]
    });

    out.push(...part);
    chunks += 1;
    start = end + 1n;
  }

  console.log(
    `[readVolume] chunked getLogs: span=${Number(toBlock - fromBlock) + 1} blocks, chunks=${chunks}, maxSpan=${maxSpan}`,
  );
  return out;
}

/**
 * Smart getLogs:
 *  - Try single-shot first
 *  - If provider complains (10-block limit, max results), fallback to chunked
 */
async function getLogsSmart(addresses, fromBlock, toBlock) {
  const span = Number(toBlock - fromBlock) + 1;

  try {
    const logs = await client.getLogs({
      address: addresses,
      fromBlock,
      toBlock,
      event: EVT_TRANSFER,
    });
    console.log(`[readVolume] single getLogs ok: span=${span}`);
    return logs;
  } catch (e) {
    const txt = errorText(e);
    const isTenBlock = txt.includes("10 block");
    const isTooMany =
      txt.includes("max results 20000") || txt.includes("exceeds max results");

    if (isTenBlock) {
      console.warn("[readVolume] 10-block limit → chunk by 10");
      return getLogsChunked(addresses, fromBlock, toBlock, 10);
    }
    if (isTooMany) {
      console.warn(
        "[readVolume] too many results → chunk down 2000→1000→200→50→10",
      );
      for (const s of [2000, 1000, 200, 50, 10]) {
        try {
          return await getLogsChunked(addresses, fromBlock, toBlock, s);
        } catch {
          // try next smaller chunk size
        }
      }
      return getLogsChunked(addresses, fromBlock, toBlock, 10);
    }

    console.error("[readVolume] unexpected getLogs error:", e);
    throw e;
  }
}

/* =============================== Public Types ============================== */
/**
 * @typedef {{ address:`0x${string}`, decimals:number, priceUsd:number }} VolumeToken
 * @typedef {{ pool:`0x${string}`, tokens:VolumeToken[], windowMinutes?:number }} ReadVolumeArgs
 * @typedef {{ [addr:`0x${string}`]: { in_usd:number, out_usd:number } }} TokenBreakdown
 */

/* ================================ Public API ============================== */
/**
 * Read last-1h USD volume for a pool using ERC-20 Transfer logs.
 * - Caller injects token decimals and USD prices.
 * - Returns total USD volume + per-token IN/OUT (priced tokens only).
 *
 * @param {ReadVolumeArgs} args
 * @returns {Promise<{
 *   timestamp: string,
 *   pool: `0x${string}`,
 *   window: { start_iso: string, end_iso: string, minutes: number },
 *   diagnostics: {
 *     fromBlock: string, toBlock: string, spanBlocks: number,
 *     logs: number, missingPrices: string[], strictTime: boolean
 *   },
 *   txCount: number,
 *   volume_usd: number,
 *   token_breakdown: TokenBreakdown
 * }>}
 */
export async function readVolume(args) {
  const pool = String(args.pool).toLowerCase();
  const windowMinutes = Number(args.windowMinutes ?? 60);

  // Normalize tokens and separate by price availability
  const all = (args.tokens || []).map((t) => ({
    address: String(t.address).toLowerCase(),
    decimals: Number(t.decimals),
    priceUsd: Number(t.priceUsd) || 0,
  }));
  const priced = all.filter((t) => t.priceUsd > 0);
  const missingPrices = all
    .filter((t) => t.priceUsd <= 0)
    .map((t) => t.address);

  if (missingPrices.length) {
    console.warn(
      `[readVolume] missing prices for: ${missingPrices.join(", ")}`,
    );
  }
  if (priced.length === 0) {
    throw new Error(
      `[readVolume] no priced tokens for pool ${args.pool}. ` +
      `Need priceUsd > 0 for at least one of: ${all.map((t) => t.address).join(", ")}`,
    );
  }
  if (priced.length !== all.length) {
    console.warn(
      `[readVolume] single-sided mode: tracking only ${priced.map((t) => t.address).join(", ")}`,
    );
  }

  const tokenMeta = Object.fromEntries(priced.map((t) => [t.address, t]));

  // --- Resolve block window & strict time bounds ---
  const toBlock = await client.getBlockNumber();
  const { fromBlock, tEnd } = await estimateFromBlock(
    toBlock,
    windowMinutes * 60,
  );
  const tStart = tEnd - BigInt(windowMinutes * 60);

  // --- Fetch logs (single-shot → fallback chunked) ---
  const addresses = priced.map((t) => t.address);
  const logs = await getLogsSmart(addresses, fromBlock, toBlock);

  // --- Build block timestamp map for strict time filter (optional) ---
  const uniqBlocks = [...new Set(logs.map((l) => l.blockNumber))];

  // If there are too many distinct blocks, skip strict time filtering.
  let strictTime = uniqBlocks.length <= 1500;

  const tsMap = new Map();
  if (strictTime) {
    try {
      // Fetch block timestamps with small parallelism + retry
      const limit = 4;
      for (let i = 0; i < uniqBlocks.length; i += limit) {
        const slice = uniqBlocks.slice(i, i + limit);
        const parts = await Promise.all(
          slice.map((bn) =>
            withRetry(() => client.getBlock({ blockNumber: bn })),
          ),
        );
        parts.forEach((b, idx) => tsMap.set(slice[idx], b.timestamp));
      }
    } catch {
      strictTime = false;
      console.warn(
        "[readVolume] fallback: skip strict timestamp filter due to getBlock timeout",
      );
    }
  }

  /** @type {Map<string, Array<{addr:string, dir:'IN'|'OUT', usd:number}>>} */
  const byTx = new Map();

  for (const log of logs) {
    let ev;
    try {
      ev = decodeEventLog({
        abi: [EVT_TRANSFER],
        data: log.data,
        topics: log.topics,
      });
    } catch {
      continue; // unrelated or decode failure
    }
    if (ev.eventName !== "Transfer") continue;

    // Strict time window filter (only when enabled)
    if (strictTime) {
      const ts = tsMap.get(log.blockNumber);
      if (!ts || ts < tStart || ts > tEnd) continue;
    }

    // Direction relative to the pool address
    const from = String(ev.args.from).toLowerCase();
    const to = String(ev.args.to).toLowerCase();
    const dir = to === pool ? "IN" : from === pool ? "OUT" : null;
    if (!dir) continue;

    // Only priced tokens were requested in getLogs; still guard by map
    const addr = String(log.address).toLowerCase();
    const meta = tokenMeta[addr];
    if (!meta) continue;

    const amount = Number(formatUnits(ev.args.value, meta.decimals)) || 0;
    const usd = amount * meta.priceUsd;
    if (usd <= 0) continue;

    const arr = byTx.get(log.transactionHash) || [];
    arr.push({ addr, dir, usd });
    byTx.set(log.transactionHash, arr);
  }

  // --- Aggregate per transaction ---
  /** @type {TokenBreakdown} */
  const token_breakdown = {};
  let total = 0;
  let txCount = 0;

  for (const [, entries] of byTx) {
    let inUsd = 0,
      outUsd = 0;

    for (const e of entries) {
      if (!token_breakdown[e.addr])
        token_breakdown[e.addr] = { in_usd: 0, out_usd: 0 };

      if (e.dir === "IN") {
        inUsd += e.usd;
        token_breakdown[e.addr].in_usd += e.usd;
      } else {
        outUsd += e.usd;
        token_breakdown[e.addr].out_usd += e.usd;
      }
    }

    // Use MIN if both sides have priced flow; otherwise MAX for single-sided lower bound.
    const hasBoth = inUsd > 0 && outUsd > 0;
    const v = hasBoth ? Math.min(inUsd, outUsd) : Math.max(inUsd, outUsd);

    if (v > 0) {
      total += v;
      txCount += 1;
    }

    // For deep debugging:
    // console.debug(`[readVolume] tx in=${inUsd.toFixed(4)} out=${outUsd.toFixed(4)} -> v=${v.toFixed(4)} (hasBoth=${hasBoth})`);
  }

  // Round per-token breakdown
  for (const k of Object.keys(token_breakdown)) {
    token_breakdown[k].in_usd = round4(token_breakdown[k].in_usd || 0);
    token_breakdown[k].out_usd = round4(token_breakdown[k].out_usd || 0);
  }

  // --- Final payload ---
  return {
    timestamp: new Date().toISOString(),
    pool: args.pool,
    window: {
      start_iso: new Date(Number(tStart) * 1000).toISOString(),
      end_iso: new Date(Number(tEnd) * 1000).toISOString(),
      minutes: windowMinutes,
    },
    diagnostics: {
      fromBlock: `0x${fromBlock.toString(16)}`,
      toBlock: `0x${toBlock.toString(16)}`,
      spanBlocks: Number(toBlock - fromBlock) + 1,
      logs: logs.length,
      missingPrices,
      strictTime,
    },
    txCount,
    volume_usd: round(total, 2),
    token_breakdown,
  };
}
