/**
 * What the native binding is compiled from, as repository-relative paths: the Rust workspace, its toolchain and its
 * cargo configuration. Each binding's build record holds their digest. A release rewrites this package's manifest
 * (napi prepublish adds its optionalDependencies) before it packs the archives, so the manifest is not among them.
 */
export const RUST_SOURCES = ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", ".cargo", "crates"];

/**
 * What `npm run build` builds the native binding from: the Rust sources and this package's build scripts and manifest.
 * The natives step's stamp hashes them.
 */
export const NATIVE_SOURCES = [...RUST_SOURCES, "packages/natives/scripts", "packages/natives/package.json"];
