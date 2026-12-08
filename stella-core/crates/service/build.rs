fn main() -> Result<(), Box<dyn std::error::Error>> {
    // protoc livré avec la dépendance : rien à installer sur la machine de fabrication.
    std::env::set_var("PROTOC", protoc_bin_vendored::protoc_bin_path()?);
    tonic_build::configure()
        .build_server(true)
        .build_client(true)
        .compile_protos(&["../../proto/stella_core.proto"], &["../../proto"])?;
    println!("cargo:rerun-if-changed=../../proto/stella_core.proto");
    Ok(())
}
