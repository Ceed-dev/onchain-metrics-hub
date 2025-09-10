// getUaw.js
// -----------------------------------------------------------------------------
// UAW (Unique Active Wallets) in the last N minutes (default 60).
//
// Strategy
//   - Exactly 2 eth_getLogs calls using topics OR per slot:
//       • Case A: topics[2] = pool (to == any pool)
//       • Case B: topics[1] = pool (from == any pool)
//   - Strict time window without per-block fan-out:
//       • Estimate a [fromBlock, toBlock] range
//       • Binary search a cutoff block whose timestamp >= tStart
//       • Filter by blockNumber >= cutoffBlock
//   - Robustness:
//       • Single-shot getLogs, fallback to chunked queries on provider limits
//       • Deduplicate logs (some events can appear in both cases)
//       • ZERO address ignored; pool↔pool transfers ignored
//
// Notes
//   - No pricing or decimals logic here.
//   - dApp-wide unique: union addresses across all pools.
// -----------------------------------------------------------------------------

/* ================================= Imports ================================= */
import { createPublicClient, http, decodeEventLog, parseAbiItem } from "viem";
import { ENV } from "./config.js";

/* ============================== RPC Client ================================= */
const client = createPublicClient({ transport: http(ENV.ALCHEMY_URL) });

/* =========================== ERC-20 Transfer ABI =========================== */
const EVT_TRANSFER = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)",
);
/** Keccak256("Transfer(address,address,uint256)") */
const TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/* ================================== Utils ================================= */
/** Left-pad an EVM address to a 32-byte topic hex string. */
const addrToTopic = (addr) => {
  const a = String(addr).toLowerCase().replace(/^0x/, "");
  return "0x" + "0".repeat(64 - a.length) + a;
};

/** Render a compact lowercase error text from viem error (for heuristics). */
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
 * Estimate fromBlock to cover a time window (sec) using recent avg sec/block.
 * Adds a safety multiplier to ensure the window is fully covered.
 */
async function estimateFromBlock(toBlock, windowSec, safety = 1.6) {
  const back = 100n;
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
 * Binary search the smallest blockNumber whose timestamp >= tStart.
 * Avoids per-block timestamp fan-out for all logs.
 */
async function findCutoffBlock(tStart, fromBlock, toBlock) {
  let lo = fromBlock,
    hi = toBlock,
    ans = fromBlock;
  while (lo <= hi) {
    const mid = lo + ((hi - lo) >> 1n); // BigInt midpoint
    const b = await client.getBlock({ blockNumber: mid });
    if (b.timestamp >= tStart) {
      ans = mid;
      if (mid === 0n) break;
      hi = mid - 1n;
    } else {
      lo = mid + 1n;
    }
  }
  return ans;
}

/* =============================== getLogs helpers =========================== */
/** Chunked getLogs (topics version) over [fromBlock, toBlock] with max span. */
async function getLogsChunkedTopics(topics, fromBlock, toBlock, maxSpan) {
  const out = [];
  let start = fromBlock;
  const step = BigInt(maxSpan);
  let chunks = 0;

  while (start <= toBlock) {
    let end = start + step;
    if (end > toBlock) end = toBlock;
    const part = await client.getLogs({
      fromBlock: start,
      toBlock: end,
      topics,
    });
    out.push(...part);
    chunks += 1;
    start = end + 1n;
  }

  console.log(
    `[getUaw] chunked getLogs: span=${Number(toBlock - fromBlock) + 1} blocks, chunks=${chunks}, maxSpan=${maxSpan}`,
  );
  return out;
}

/**
 * Smart getLogs (topics version):
 *  - Try single-shot first
 *  - On provider limits (10-block / too many results), fallback chunked
 */
async function getLogsSmartTopics(topics, fromBlock, toBlock) {
  const span = Number(toBlock - fromBlock) + 1;
  try {
    const logs = await client.getLogs({ fromBlock, toBlock, topics });
    console.log(`[getUaw] single getLogs ok: span=${span}`);
    return logs;
  } catch (e) {
    const txt = errorText(e);
    const isTenBlock = txt.includes("10 block");
    const isTooMany =
      txt.includes("max results 20000") || txt.includes("exceeds max results");

    if (isTenBlock) {
      console.warn("[getUaw] 10-block limit → chunk by 10");
      return getLogsChunkedTopics(topics, fromBlock, toBlock, 10);
    }
    if (isTooMany) {
      console.warn(
        "[getUaw] too many results → chunk down 2000→1000→200→50→10",
      );
      for (const s of [2000, 1000, 200, 50, 10]) {
        try {
          return await getLogsChunkedTopics(topics, fromBlock, toBlock, s);
        } catch {
          /* try next size */
        }
      }
      return getLogsChunkedTopics(topics, fromBlock, toBlock, 10);
    }

    console.error("[getUaw] unexpected getLogs error:", e);
    throw e;
  }
}

/* ================================ Public API =============================== */
/**
 * dApp-wide UAW for the last windowMinutes (default 60).
 * - Pools may be given as strings or objects { pool }.
 * - Returns the unique count of counterparties (non-zero, non-pool addresses)
 *   that interacted with any of the pools in the window.
 *
 * @param {Array<{pool:`0x${string}`}|`0x${string}`>} pools
 * @param {{ windowMinutes?: number }} [opt]
 * @returns {Promise<number>} UAW count
 */
export async function getUawForDapp(pools, opt = {}) {
  // Normalize inputs → dApp-wide pool set (lowercased)
  const poolSet = new Set(
    (pools || []).map((p) =>
      (typeof p === "string" ? p : p.pool).toLowerCase(),
    ),
  );
  if (poolSet.size === 0) return 0;

  const poolTopics = Array.from(poolSet).map(addrToTopic);
  const windowMinutes = Number(opt.windowMinutes ?? 60);

  // Block window & start timestamp
  const toBlock = await client.getBlockNumber();
  const { fromBlock, tEnd } = await estimateFromBlock(
    toBlock,
    windowMinutes * 60,
  );
  const tStart = tEnd - BigInt(windowMinutes * 60);

  // Two queries due to topics OR limitation across slots:
  //  - Case A: to == pool   → topics[2] = pool
  //  - Case B: from == pool → topics[1] = pool
  const logsTo = await getLogsSmartTopics(
    [TRANSFER_TOPIC, null, poolTopics],
    fromBlock,
    toBlock,
  );
  const logsFrom = await getLogsSmartTopics(
    [TRANSFER_TOPIC, poolTopics, null],
    fromBlock,
    toBlock,
  );

  // Deduplicate logs (blockHash + logIndex is unique per log)
  const allLogs = [];
  const seen = new Set();
  for (const l of [...logsTo, ...logsFrom]) {
    const key = `${l.blockHash}-${l.logIndex}`;
    if (!seen.has(key)) {
      seen.add(key);
      allLogs.push(l);
    }
  }

  // Find cutoff block (first block with timestamp >= tStart)
  const cutoffBlock = await findCutoffBlock(tStart, fromBlock, toBlock);

  // Collect unique counterparties across the whole dApp
  const addresses = new Set();
  for (const log of allLogs) {
    // Strict 1h by blockNumber
    if (log.blockNumber < cutoffBlock) continue;

    let ev;
    try {
      ev = decodeEventLog({
        abi: [EVT_TRANSFER],
        data: log.data,
        topics: log.topics,
      });
    } catch {
      continue; // skip undecodable
    }
    if (ev.eventName !== "Transfer") continue;

    const from = String(ev.args.from).toLowerCase();
    const to = String(ev.args.to).toLowerCase();

    if (poolSet.has(to)) {
      // user -> pool
      if (from !== ZERO_ADDRESS && !poolSet.has(from)) addresses.add(from);
    } else if (poolSet.has(from)) {
      // pool -> user
      if (to !== ZERO_ADDRESS && !poolSet.has(to)) addresses.add(to);
    }
  }

  return addresses.size;
}
