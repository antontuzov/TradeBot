/**
 * /swap command handler.
 *
 * Usage (Telegram):
 *   /swap <mint_in> <mint_out> <amount_base_units> [slippage_bps]
 *
 * Example (0.1 SOL -> USDC at 0.5% max slippage):
 *   /swap So11111111111111111111111111111111111111112 EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v 100000000 50
 */

import type { Bot, Context } from "grammy";
import { PublicKey } from "@solana/web3.js";
import {
  EngineUnavailableError,
  executeSwap,
  type SwapRequest,
} from "../grpc-client";

/** Default max slippage when the user omits the 4th argument: 1%. */
const DEFAULT_SLIPPAGE_BPS = 100;
/** Hard ceiling; anything above 100% is nonsensical. */
const MAX_SLIPPAGE_BPS = 10_000;

/** Result of parsing the raw command arguments. */
type ParseResult =
  | { readonly ok: true; readonly request: Omit<SwapRequest, "userWallet"> }
  | { readonly ok: false; readonly error: string };

const USAGE = [
  "Usage:",
  "/swap <mint_in> <mint_out> <amount_base_units> [slippage_bps]",
  "",
  "Example (0.1 SOL → USDC, 0.5% slippage):",
  "/swap So11111111111111111111111111111111111111112 EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v 100000000 50",
].join("\n");

/**
 * Resolves the wallet PUBLIC key for a Telegram user.
 *
 * Phase 1: a single demo wallet from the environment so the end-to-end path
 * can be exercised immediately.
 *
 * Phase 2 (wallet management): this becomes a database lookup
 * (telegram_user_id -> wallet record). The bot will store per-user keypairs
 * encrypted at rest (AES-256-GCM under a KMS-held master key) and pass only
 * an opaque `keystore_ref` to the Rust engine — the secret key NEVER crosses
 * the gRPC boundary in plaintext. See /proto/trading.proto for the design.
 */
function resolveUserWallet(telegramUserId: number): string | null {
  void telegramUserId; // used by the Phase 2 DB lookup
  const demoWallet = process.env.DEMO_USER_WALLET;
  if (demoWallet === undefined || demoWallet.length === 0) {
    return null;
  }
  return demoWallet;
}

/** Validates that a string is a well-formed base58 Solana public key. */
function isValidPubkey(value: string): boolean {
  try {
    // Constructor throws on malformed base58 / wrong byte length.
    new PublicKey(value);
    return true;
  } catch {
    return false;
  }
}

function parseSwapArgs(rawArgs: string): ParseResult {
  const parts = rawArgs.trim().split(/\s+/).filter((p) => p.length > 0);

  if (parts.length < 3 || parts.length > 4) {
    return { ok: false, error: USAGE };
  }

  // parts.length is validated above, but noUncheckedIndexedAccess still
  // types indexed reads as `string | undefined` — narrow explicitly.
  const [mintIn, mintOut, amountRaw, slippageRaw] = parts;
  if (mintIn === undefined || mintOut === undefined || amountRaw === undefined) {
    return { ok: false, error: USAGE };
  }

  if (!isValidPubkey(mintIn)) {
    return { ok: false, error: `Invalid input mint address: ${mintIn}` };
  }
  if (!isValidPubkey(mintOut)) {
    return { ok: false, error: `Invalid output mint address: ${mintOut}` };
  }
  if (mintIn === mintOut) {
    return { ok: false, error: "Input and output mints must differ." };
  }

  // Amount: positive integer in raw base units. Validate as a string and keep
  // it as a string — u64 can exceed Number.MAX_SAFE_INTEGER.
  if (!/^[0-9]+$/.test(amountRaw)) {
    return {
      ok: false,
      error:
        "Amount must be a positive integer in raw base units " +
        "(e.g. 100000000 = 0.1 SOL).",
    };
  }
  let amount: bigint;
  try {
    amount = BigInt(amountRaw);
  } catch {
    return { ok: false, error: `Amount is not a valid integer: ${amountRaw}` };
  }
  if (amount <= 0n) {
    return { ok: false, error: "Amount must be greater than zero." };
  }
  if (amount > 18_446_744_073_709_551_615n) {
    return { ok: false, error: "Amount exceeds the maximum u64 value." };
  }

  let slippageBps = DEFAULT_SLIPPAGE_BPS;
  if (slippageRaw !== undefined) {
    if (!/^[0-9]+$/.test(slippageRaw)) {
      return {
        ok: false,
        error: "Slippage must be a non-negative integer (basis points).",
      };
    }
    slippageBps = Number.parseInt(slippageRaw, 10);
    if (slippageBps > MAX_SLIPPAGE_BPS) {
      return {
        ok: false,
        error: `Slippage cannot exceed ${MAX_SLIPPAGE_BPS} bps (100%).`,
      };
    }
  }

  return {
    ok: true,
    request: {
      tokenMintIn: mintIn,
      tokenMintOut: mintOut,
      amount: amount.toString(),
      slippageBps,
    },
  };
}

/** Registers the /swap command on the bot. */
export function registerSwapCommand(bot: Bot<Context>): void {
  bot.command("swap", async (ctx) => {
    const fromId = ctx.from?.id;
    if (fromId === undefined) {
      await ctx.reply("Could not identify the sender of this command.");
      return;
    }

    const parsed = parseSwapArgs(ctx.match);
    if (!parsed.ok) {
      await ctx.reply(parsed.error);
      return;
    }

    const userWallet = resolveUserWallet(fromId);
    if (userWallet === null) {
      await ctx.reply(
        "No wallet is linked to your account yet. " +
          "(Phase 1: set DEMO_USER_WALLET in the bot's .env file.)",
      );
      return;
    }

    const pending = await ctx.reply("⏳ Executing swap...");

    try {
      const response = await executeSwap({ userWallet, ...parsed.request });

      if (response.status === "SWAP_STATUS_SUCCESS") {
        await ctx.api.editMessageText(
          pending.chat.id,
          pending.message_id,
          [
            "✅ Swap submitted!",
            "",
            `Signature: ${response.txSignature}`,
            `https://solscan.io/tx/${response.txSignature}`,
          ].join("\n"),
        );
      } else {
        const reason =
          response.errorMessage.length > 0
            ? response.errorMessage
            : "The engine rejected the swap without details.";
        await ctx.api.editMessageText(
          pending.chat.id,
          pending.message_id,
          `❌ Swap failed: ${reason}`,
        );
      }
    } catch (error: unknown) {
      // Transport-level failure: engine down, deadline exceeded, etc.
      const friendly =
        error instanceof EngineUnavailableError
          ? "⚠️ The trading engine is currently unreachable. " +
            "Please try again in a moment."
          : "⚠️ An unexpected error occurred while executing your swap. " +
            "Please try again.";

      console.error("[/swap] execution error:", error);

      // editMessageText can itself fail (message deleted, etc.) — never let
      // an error escape a handler and crash the bot's update loop.
      await ctx.api
        .editMessageText(pending.chat.id, pending.message_id, friendly)
        .catch(async () => {
          await ctx.reply(friendly).catch((replyError: unknown) => {
            console.error("[/swap] failed to notify user:", replyError);
          });
        });
    }
  });
}
