//! Build script: compiles the shared protobuf definitions into Rust code.
//!
//! Requires `protoc` to be installed on the build machine:
//!   macOS:  brew install protobuf
//!   Linux:  apt install -y protobuf-compiler
//!
//! The generated module is emitted into $OUT_DIR and pulled into the crate
//! via `tonic::include_proto!("trading")` in `src/grpc_server.rs`.

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Re-run the build script whenever the shared proto changes.
    println!("cargo:rerun-if-changed=../../proto/trading.proto");

    tonic_build::configure()
        // The engine is a server only; the TS bot is the client.
        .build_server(true)
        .build_client(false)
        .compile_protos(&["../../proto/trading.proto"], &["../../proto"])?;

    Ok(())
}
