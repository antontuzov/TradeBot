//! gRPC transport layer: implements the `ExecutionEngine` service defined in
//! /proto/trading.proto and delegates all business logic to [`crate::engine`].
//!
//! Error-mapping policy:
//!   * Validation errors (bad pubkey, zero amount, ...) -> a FAILED
//!     `SwapResponse` with a human-readable `error_message`, so the TS bot
//!     can relay it straight to the Telegram user.
//!   * Infrastructure errors (RPC down, etc.) -> also a FAILED response.
//!     We deliberately avoid gRPC error statuses for domain failures so the
//!     client only has to handle transport-level errors (UNAVAILABLE,
//!     DEADLINE_EXCEEDED) as exceptional paths.

use std::sync::Arc;

use tonic::{Request, Response, Status};
use tracing::{info, warn};

use crate::engine::{SwapExecutor, SwapParams};

/// Generated protobuf/tonic code for the `trading` package.
pub mod pb {
    tonic::include_proto!("trading");
}

use pb::execution_engine_server::{ExecutionEngine, ExecutionEngineServer};
use pb::{SwapRequest, SwapResponse, SwapStatus};

/// gRPC service wrapper around the shared [`SwapExecutor`].
pub struct ExecutionEngineService {
    executor: Arc<SwapExecutor>,
}

impl ExecutionEngineService {
    pub fn new(executor: Arc<SwapExecutor>) -> Self {
        Self { executor }
    }

    /// Convenience constructor producing the tonic server wrapper that
    /// `main.rs` mounts on the router.
    pub fn into_server(self) -> ExecutionEngineServer<Self> {
        ExecutionEngineServer::new(self)
    }
}

#[tonic::async_trait]
impl ExecutionEngine for ExecutionEngineService {
    async fn execute_swap(
        &self,
        request: Request<SwapRequest>,
    ) -> Result<Response<SwapResponse>, Status> {
        let remote = request
            .remote_addr()
            .map(|a| a.to_string())
            .unwrap_or_else(|| "unknown".to_string());
        let req = request.into_inner();

        info!(
            peer = %remote,
            user_wallet = %req.user_wallet,
            mint_in = %req.token_mint_in,
            mint_out = %req.token_mint_out,
            amount = req.amount,
            slippage_bps = req.slippage_bps,
            "received ExecuteSwap request"
        );

        // Validate + parse the wire payload into strong types.
        let params = match SwapParams::try_new(
            &req.user_wallet,
            &req.token_mint_in,
            &req.token_mint_out,
            req.amount,
            req.slippage_bps,
        ) {
            Ok(params) => params,
            Err(err) => {
                warn!(error = %err, "rejected invalid swap request");
                return Ok(Response::new(SwapResponse {
                    tx_signature: String::new(),
                    status: SwapStatus::Failed as i32,
                    error_message: err.to_string(),
                }));
            }
        };

        // Delegate to the engine. Phase 2 swaps the mock out for the real
        // pipeline without touching anything in this file.
        match self.executor.execute_swap(&params).await {
            Ok(signature) => Ok(Response::new(SwapResponse {
                tx_signature: signature.to_string(),
                status: SwapStatus::Success as i32,
                error_message: String::new(),
            })),
            Err(err) => {
                warn!(error = %err, "swap execution failed");
                Ok(Response::new(SwapResponse {
                    tx_signature: String::new(),
                    status: SwapStatus::Failed as i32,
                    error_message: err.to_string(),
                }))
            }
        }
    }
}
