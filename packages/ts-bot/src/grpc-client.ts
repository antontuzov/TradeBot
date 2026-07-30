/**
 * gRPC client for the Rust execution engine (rs-engine).
 *
 * Loads /proto/trading.proto at runtime via @grpc/proto-loader and exposes a
 * single, strongly-typed, promisified `executeSwap` function.
 *
 * SECURITY NOTE (private keys):
 * This channel NEVER carries secret key material. The bot sends the user's
 * PUBLIC key only. In Phase 2, signing authority is referenced by an opaque
 * `keystore_ref` that the Rust engine resolves against its own local
 * encrypted keystore (or the bot sends a sealed-box payload encrypted to the
 * engine's X25519 public key). See the header of /proto/trading.proto for the
 * full key-handling design.
 */

import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Wire types (mirror /proto/trading.proto; proto-loader converts snake_case
// field names to camelCase because `keepCase: false`).
// ---------------------------------------------------------------------------

export interface SwapRequest {
  /** Base58 PUBLIC key of the user's wallet. Never a secret key. */
  readonly userWallet: string;
  /** Base58 mint address of the token being sold. */
  readonly tokenMintIn: string;
  /** Base58 mint address of the token being bought. */
  readonly tokenMintOut: string;
  /** Raw base units as a decimal string (uint64 — `longs: String`). */
  readonly amount: string;
  /** Max slippage in basis points (100 = 1%). */
  readonly slippageBps: number;
}

export type SwapStatus =
  | "SWAP_STATUS_UNSPECIFIED"
  | "SWAP_STATUS_SUCCESS"
  | "SWAP_STATUS_FAILED";

export interface SwapResponse {
  readonly txSignature: string;
  readonly status: SwapStatus;
  readonly errorMessage: string;
}

// ---------------------------------------------------------------------------
// Typed view over the dynamically-loaded package definition.
// ---------------------------------------------------------------------------

type ExecuteSwapCallback = (
  error: grpc.ServiceError | null,
  response?: SwapResponse,
) => void;

interface ExecutionEngineClient extends grpc.Client {
  ExecuteSwap(
    request: SwapRequest,
    options: grpc.CallOptions,
    callback: ExecuteSwapCallback,
  ): grpc.ClientUnaryCall;
}

interface ExecutionEngineClientCtor {
  new (
    address: string,
    credentials: grpc.ChannelCredentials,
    options?: grpc.ClientOptions,
  ): ExecutionEngineClient;
}

interface TradingGrpcPackage {
  readonly trading: {
    readonly ExecutionEngine: ExecutionEngineClientCtor;
  };
}

// ---------------------------------------------------------------------------
// Client construction
// ---------------------------------------------------------------------------

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
// src/ -> ts-bot/ -> packages/ -> repo root -> proto/trading.proto
const PROTO_PATH = path.resolve(CURRENT_DIR, "../../../proto/trading.proto");

/** Per-call deadline. The engine mocks instantly today; real swaps involving
 *  confirmation polling will need this raised or made configurable. */
const CALL_DEADLINE_MS = 15_000;

const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
  keepCase: false, // snake_case -> camelCase
  longs: String, // uint64 -> string (JS numbers are unsafe past 2^53)
  enums: String, // enum -> string literal union
  defaults: true,
  oneofs: true,
});

const grpcPackage = grpc.loadPackageDefinition(
  packageDefinition,
) as unknown as TradingGrpcPackage;

const ENGINE_GRPC_URL = process.env.ENGINE_GRPC_URL ?? "localhost:50051";

/**
 * Singleton client. @grpc/grpc-js multiplexes concurrent calls over a single
 * HTTP/2 connection, so one client instance serves the whole bot.
 *
 * `createInsecure()` is acceptable ONLY because the engine binds to loopback.
 * If the engine ever moves to another host, switch to
 * `grpc.credentials.createSsl(...)` with mutual TLS.
 */
const client: ExecutionEngineClient = new grpcPackage.trading.ExecutionEngine(
  ENGINE_GRPC_URL,
  grpc.credentials.createInsecure(),
  {
    "grpc.keepalive_time_ms": 30_000,
    "grpc.keepalive_timeout_ms": 5_000,
  },
);

/** Thrown when the gRPC transport itself fails (engine down, timeout, ...). */
export class EngineUnavailableError extends Error {
  public readonly code: grpc.status;

  public constructor(cause: grpc.ServiceError) {
    super(`execution engine unreachable: ${cause.details || cause.message}`);
    this.name = "EngineUnavailableError";
    this.code = cause.code;
  }
}

/**
 * Calls `ExecutionEngine.ExecuteSwap` on the Rust engine.
 *
 * Rejects with {@link EngineUnavailableError} on transport-level failures.
 * Domain failures (bad mint, slippage exceeded, ...) resolve normally with
 * `status === "SWAP_STATUS_FAILED"` and a populated `errorMessage`.
 */
export function executeSwap(request: SwapRequest): Promise<SwapResponse> {
  return new Promise<SwapResponse>((resolve, reject) => {
    const deadline = new Date(Date.now() + CALL_DEADLINE_MS);

    client.ExecuteSwap(request, { deadline }, (error, response) => {
      if (error !== null) {
        reject(new EngineUnavailableError(error));
        return;
      }
      if (response === undefined) {
        reject(
          new Error("execution engine returned an empty response payload"),
        );
        return;
      }
      resolve(response);
    });
  });
}

/** Gracefully closes the underlying HTTP/2 channel (used on shutdown). */
export function closeEngineClient(): void {
  client.close();
}
