/**
 * What a native binding is built from, as repository-relative paths: the Rust workspace, its toolchain and cargo
 * configuration, and this package's build scripts. Each binding's build record holds their digest. A release rewrites
 * this package's manifest (napi prepublish adds its optionalDependencies) before it packs the archives, so the manifest
 * is not among them.
 */
export const BINDING_SOURCES = [
	"Cargo.toml",
	"Cargo.lock",
	"rust-toolchain.toml",
	".cargo",
	"crates",
	"packages/natives/scripts",
];

/** What `npm run build` builds the native binding from: the binding's sources and this package's manifest. */
export const NATIVE_SOURCES = [...BINDING_SOURCES, "packages/natives/package.json"];
