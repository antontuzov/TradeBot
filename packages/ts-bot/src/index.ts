/**
 * ts-bot entrypoint: boots the Grammy Telegram bot and wires up commands.
 *
 * Runtime: Bun (`bun run src/index.ts`).
 *
 * Environment (.env — see .env.example):
 *   TELEGRAM_BOT_TOKEN  token from @BotFather (required)
 *   ENGINE_GRPC_URL     Rust engine address (default: localhost:50051)
 *   DEMO_USER_WALLET    Phase-1 demo wallet PUBLIC key (base58)
 */

import "dotenv/config";
import { Bot, GrammyError, HttpError, type Context } from "grammy";
import { closeEngineClient } from "./grpc-client";
import { registerSwapCommand } from "./commands/swap";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    console.error(
      `Missing required environment variable ${name}. ` +
        "Copy .env.example to .env and fill it in.",
    );
    process.exit(1);
  }
  return value;
}

const BOT_TOKEN = requireEnv("TELEGRAM_BOT_TOKEN");

const bot = new Bot<Context>(BOT_TOKEN);

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

bot.command("start", async (ctx) => {
  await ctx.reply(
    [
      "⚡ Solana Trading Bot",
      "",
      "Commands:",
      "/swap <mint_in> <mint_out> <amount_base_units> [slippage_bps] — execute a swap",
      "/help — show detailed usage",
    ].join("\n"),
  );
});

bot.command("help", async (ctx) => {
  await ctx.reply(
    [
      "How to swap:",
      "",
      "/swap <mint_in> <mint_out> <amount_base_units> [slippage_bps]",
      "",
      "• amount is in RAW base units (1 SOL = 1000000000 lamports)",
      "• slippage_bps is optional, default 100 (= 1%)",
      "",
      "Example — swap 0.1 SOL to USDC with 0.5% max slippage:",
      "/swap So11111111111111111111111111111111111111112 EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v 100000000 50",
    ].join("\n"),
  );
});

registerSwapCommand(bot);

// ---------------------------------------------------------------------------
// Global error boundary — a thrown handler error must never kill the bot.
// ---------------------------------------------------------------------------

bot.catch((err) => {
  const ctx = err.ctx;
  console.error(`Error handling update ${ctx.update.update_id}:`);

  const e = err.error;
  if (e instanceof GrammyError) {
    console.error("Telegram API error:", e.description);
  } else if (e instanceof HttpError) {
    console.error("Network error contacting Telegram:", e);
  } else {
    console.error("Unhandled error in middleware:", e);
  }
});

// ---------------------------------------------------------------------------
// Startup / graceful shutdown
// ---------------------------------------------------------------------------

function shutdown(signal: string): void {
  console.log(`Received ${signal}, shutting down...`);
  // Stop long-polling first, then release the gRPC channel.
  bot
    .stop()
    .catch((error: unknown) => {
      console.error("Error stopping bot:", error);
    })
    .finally(() => {
      closeEngineClient();
      process.exit(0);
    });
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

console.log("Starting Telegram bot (long polling)...");

bot.start({
  onStart: (botInfo) => {
    console.log(`Bot @${botInfo.username} is up and listening for commands.`);
  },
});
