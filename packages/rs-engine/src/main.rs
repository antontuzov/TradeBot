//! rs-engine entrypoint: boots the Tokio runtime and serves the
//! `ExecutionEngine` gRPC service on 127.0.0.1:50051.
//!
//! Environment variables:
//!   GRPC_BIND_ADDR  socket to bind (default: 127.0.0.1:50051 — loopback ONLY
//!                   by design; see the security note in /proto/trading.proto)
//!   RPC_URL         Solana RPC endpoint (default: devnet)
//!   RUST_LOG        tracing filter (default: "info,rs_engine=debug")

mod engine;
mod grpc_server;

use std::net::SocketAddr;
use std::sync::Arc;

use tokio::signal;
use tracing::{error, info};
use tracing_subscriber::EnvFilter;

use crate::engine::SwapExecutor;
use crate::grpc_server::ExecutionEngineService;

const DEFAULT_BIND_ADDR: &str = "127.0.0.1:50051";
const DEFAULT_RPC_URL: &str = "https://api.devnet.solana.com";

#[tokio::main]
async fn main() {
    // Structured logging; RUST_LOG overrides the default filter.
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("info,rs_engine=debug")),
        )
        .init();

    if let Err(err) = run().await {
        error!(error = %err, "engine terminated with error");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let bind_addr_raw =
        std::env::var("GRPC_BIND_ADDR").unwrap_or_else(|_| DEFAULT_BIND_ADDR.to_string());
    let bind_addr: SocketAddr = bind_addr_raw
        .parse()
        .map_err(|e| format!("invalid GRPC_BIND_ADDR `{bind_addr_raw}`: {e}"))?;

    let rpc_url = std::env::var("RPC_URL").unwrap_or_else(|_| DEFAULT_RPC_URL.to_string());

    info!(%bind_addr, %rpc_url, "starting rs-engine gRPC server");

    // Single shared executor (and thus a single RPC connection pool) across
    // all concurrent gRPC requests.
    let executor = Arc::new(SwapExecutor::new(rpc_url));
    let service = ExecutionEngineService::new(executor);

    tonic::transport::Server::builder()
        .add_service(service.into_server())
        .serve_with_shutdown(bind_addr, shutdown_signal())
        .await?;

    info!("rs-engine shut down cleanly");
    Ok(())
}

/// Resolves when the process receives SIGINT (Ctrl+C) or SIGTERM, letting
/// tonic drain in-flight requests before exiting.
async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(err) = signal::ctrl_c().await {
            error!(error = %err, "failed to install SIGINT handler");
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match signal::unix::signal(signal::unix::SignalKind::terminate()) {
            Ok(mut stream) => {
                stream.recv().await;
            }
            Err(err) => error!(error = %err, "failed to install SIGTERM handler"),
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => info!("received SIGINT, shutting down"),
        _ = terminate => info!("received SIGTERM, shutting down"),
    }
}
