//! Core swap execution logic, decoupled from the gRPC transport layer.
//!
//! `grpc_server.rs` translates protobuf messages into [`SwapParams`] and
//! delegates here. When the real Solana transaction building lands (Phase 2),
//! ONLY this file changes — the gRPC surface stays untouched.
//!
//! Phase 2 plug-in points (in execution order):
//!   1. Route discovery (Jupiter v6 quote API or direct Raydium/Orca CPMM math)
//!   2. Instruction building (swap ix + ATA creation if missing)
//!   3. Compute Unit estimation via `simulateTransaction`, then
//!      `ComputeBudgetInstruction::set_compute_unit_limit(consumed * 1.1)`
//!   4. Dynamic priority fee via `getRecentPrioritizationFees` (p75 of the
//!      last 150 slots for the writable accounts involved), then
//!      `ComputeBudgetInstruction::set_compute_unit_price(micro_lamports)`
//!   5. Signing — the keypair is loaded from the engine-local encrypted
//!      keystore (resolved by an opaque `keystore_ref`, NEVER raw key bytes
//!      over gRPC; see /proto/trading.proto header) and zeroized after use.
//!   6. Submission — Jito bundle for MEV-sensitive paths, otherwise
//!      `send_transaction` with `skip_preflight=true` + confirmation polling.

use std::str::FromStr;
use std::time::Duration;

use solana_client::nonblocking::rpc_client::RpcClient;
use solana_sdk::commitment_config::CommitmentConfig;
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::Signature;
use thiserror::Error;
use tracing::{info, instrument};

/// Errors produced by the execution engine. Mapped to gRPC statuses (or a
/// FAILED `SwapResponse`) by the transport layer.
#[derive(Debug, Error)]
pub enum EngineError {
    #[error("invalid pubkey for `{field}`: {value}")]
    InvalidPubkey { field: &'static str, value: String },

    #[error("amount must be greater than zero")]
    ZeroAmount,

    #[error("slippage_bps must be <= 10000 (100%), got {0}")]
    InvalidSlippage(u32),

    #[error("identical input and output mints: {0}")]
    IdenticalMints(Pubkey),

    /// Wrapper for RPC failures once real submission logic lands.
    #[allow(dead_code)]
    #[error("solana rpc error: {0}")]
    Rpc(String),
}

/// Validated, strongly-typed swap parameters (post proto-decoding).
#[derive(Debug, Clone)]
pub struct SwapParams {
    pub user_wallet: Pubkey,
    pub token_mint_in: Pubkey,
    pub token_mint_out: Pubkey,
    /// Raw base units (u64, exactly as on-chain).
    pub amount: u64,
    /// Max slippage in basis points (100 = 1%).
    pub slippage_bps: u32,
}

impl SwapParams {
    /// Parses and validates raw string/scalar fields coming off the wire.
    pub fn try_new(
        user_wallet: &str,
        token_mint_in: &str,
        token_mint_out: &str,
        amount: u64,
        slippage_bps: u32,
    ) -> Result<Self, EngineError> {
        let user_wallet =
            Pubkey::from_str(user_wallet).map_err(|_| EngineError::InvalidPubkey {
                field: "user_wallet",
                value: user_wallet.to_string(),
            })?;
        let token_mint_in =
            Pubkey::from_str(token_mint_in).map_err(|_| EngineError::InvalidPubkey {
                field: "token_mint_in",
                value: token_mint_in.to_string(),
            })?;
        let token_mint_out =
            Pubkey::from_str(token_mint_out).map_err(|_| EngineError::InvalidPubkey {
                field: "token_mint_out",
                value: token_mint_out.to_string(),
            })?;

        if amount == 0 {
            return Err(EngineError::ZeroAmount);
        }
        if slippage_bps > 10_000 {
            return Err(EngineError::InvalidSlippage(slippage_bps));
        }
        if token_mint_in == token_mint_out {
            return Err(EngineError::IdenticalMints(token_mint_in));
        }

        Ok(Self {
            user_wallet,
            token_mint_in,
            token_mint_out,
            amount,
            slippage_bps,
        })
    }
}

/// Owns the RPC connection(s) and executes swaps.
///
/// Held behind an `Arc` by the gRPC service so a single connection pool is
/// shared across all concurrent requests.
pub struct SwapExecutor {
    /// Non-blocking RPC client — already wired up so Phase 2 only has to use
    /// it, not thread it through the call graph.
    #[allow(dead_code)]
    rpc: RpcClient,
}

impl SwapExecutor {
    /// `rpc_url` comes from the `RPC_URL` env var (see `main.rs`).
    pub fn new(rpc_url: String) -> Self {
        let rpc = RpcClient::new_with_timeout_and_commitment(
            rpc_url,
            Duration::from_secs(10),
            CommitmentConfig::confirmed(),
        );
        Self { rpc }
    }

    /// Executes a swap. Phase 1: validates input, logs, and returns a mock
    /// signature. Phase 2: replace the body below the marker with the real
    /// pipeline described in the module docs.
    #[instrument(skip(self), fields(user = %params.user_wallet))]
    pub async fn execute_swap(&self, params: &SwapParams) -> Result<Signature, EngineError> {
        info!(
            amount = params.amount,
            slippage_bps = params.slippage_bps,
            mint_in = %params.token_mint_in,
            mint_out = %params.token_mint_out,
            "executing swap (MOCK — no transaction is submitted)"
        );

        // ------------------------------------------------------------------
        // PHASE 2 IMPLEMENTATION GOES HERE
        // (quote -> build ixs -> simulate for CU -> priority fee -> sign via
        //  local keystore -> submit via Jito/RPC -> confirm)
        // ------------------------------------------------------------------

        // `Signature::new_unique()` yields a random-but-valid base58 signature
        // so the TS side can already exercise its full happy path.
        let mock_signature = Signature::new_unique();

        info!(signature = %mock_signature, "swap complete (mock)");
        Ok(mock_signature)
    }
}
