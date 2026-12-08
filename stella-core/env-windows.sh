# Environnement de compilation de stella-core sur Windows (chaîne GNU, chemins sans espace).
# Usage : source stella-core/env-windows.sh
T="C:/stella-rust/rustup/toolchains/stable-x86_64-pc-windows-gnu"
export RUSTUP_HOME="C:/stella-rust/rustup" CARGO_HOME="C:/stella-rust/cargo"
export CARGO_TARGET_DIR="C:/stella-build/target"
export PATH="/c/stella-rust/rustup/toolchains/stable-x86_64-pc-windows-gnu/bin:/c/stella-rust/rustup/toolchains/stable-x86_64-pc-windows-gnu/lib/rustlib/x86_64-pc-windows-gnu/bin/self-contained:/c/stella-mingw64/bin:$PATH"
export CC_x86_64_pc_windows_gnu="C:/stella-mingw64/bin/gcc.exe" AR_x86_64_pc_windows_gnu="C:/stella-mingw64/bin/ar.exe"
