// services/readReserves.js
// -----------------------------------------------------------------------------
// Reserves-only reader (side-effect free).
// Purpose:
//   Read the two ERC-20 balances held by a pool (LP) contract and return
//   normalized human-readable amounts. No pricing, no USD conversion.
//
// Notes:
//   - RPC endpoint is fixed via ENV.ALCHEMY_URL.
//   - Decimals are taken from args if provided; otherwise read from chain,
//     and fallback to 18 on failure.
//   - Return shape is intentionally minimal: { amountA, amountB }.
// -----------------------------------------------------------------------------

/* ============================== Imports =================================== */
import { ENV } from "../config.js";
import { createPublicClient, http, formatUnits } from "viem";

/* ============================== RPC (fixed) ================================ */
const RPC_URL = ENV.ALCHEMY_URL;
if (!RPC_URL) {
  throw new Error(
    "Env ALCHEMY_URL is not set. Please export ALCHEMY_URL before running.",
  );
}

/* ============================ Minimal ERC-20 ABI =========================== */
/** Decimals + balanceOf only (kept tiny for reliability & speed). */
export const ERC20_ABI = [
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint8" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
];

/* ================================= Utils ================================== */
/** Round to d decimal places (default: 6). */
const round = (n, d = 6) => Math.round(n * 10 ** d) / 10 ** d;

/** Construct a viem public client against the fixed RPC. */
const createClient = () => createPublicClient({ transport: http(RPC_URL) });

/**
 * Read token decimals from chain with a safe fallback to 18.
 * Never throws: returns a sane default on failure.
 * @param {import("viem").PublicClient} client
 * @param {`0x${string}`} address
 * @returns {Promise<number>}
 */
async function safeReadDecimals(client, address) {
  try {
    const v = await client.readContract({
      address,
      abi: ERC20_ABI,
      functionName: "decimals",
    });
    const n = Number(v);
    return Number.isFinite(n) ? n : 18;
  } catch {
    return 18; // fallback
  }
}

/**
 * Read balanceOf(token, owner) with a safe fallback to 0n on failure.
 * @param {import("viem").PublicClient} client
 * @param {`0x${string}`} token
 * @param {`0x${string}`} owner
 * @returns {Promise<bigint>}
 */
async function readBalanceOf(client, token, owner) {
  try {
    return /** @type {bigint} */ (
      await client.readContract({
        address: token,
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [owner],
      })
    );
  } catch {
    return 0n;
  }
}

/* =============================== Public API =============================== */
/**
 * @typedef {{ address:`0x${string}`, decimals?:number }} TokenIn
 * @typedef {{ pool:`0x${string}`, tokenA:TokenIn, tokenB:TokenIn }} ReadReservesArgs
 */

/**
 * Read normalized amounts for tokenA/tokenB held by the given pool.
 * - If decimals are not provided, they are fetched on-chain (fallback 18).
 * - The returned amounts are rounded to 6 decimal places.
 *
 * @param {ReadReservesArgs} args
 * @returns {Promise<{ amountA:number, amountB:number }>}
 */
export async function readReserves(args) {
  const { pool, tokenA, tokenB } = args;
  const client = createClient();

  // Fetch decimals (if needed) and balances in parallel to minimize latency.
  const [decA, decB, balA, balB] = await Promise.all([
    tokenA.decimals != null
      ? Promise.resolve(Number(tokenA.decimals))
      : safeReadDecimals(client, tokenA.address),
    tokenB.decimals != null
      ? Promise.resolve(Number(tokenB.decimals))
      : safeReadDecimals(client, tokenB.address),
    readBalanceOf(client, tokenA.address, pool),
    readBalanceOf(client, tokenB.address, pool),
  ]);

  // Normalize bigint balances to human-readable numbers and round.
  const amountA = round(Number(formatUnits(balA, decA)) || 0, 6);
  const amountB = round(Number(formatUnits(balB, decB)) || 0, 6);

  return { amountA, amountB };
}
