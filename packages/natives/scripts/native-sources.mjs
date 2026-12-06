/**
 * What the native binding is built from, as repository-relative paths: the Rust workspace, its toolchain and cargo
 * configuration, and this package's build scripts and manifest. `npm run build` hashes them for the natives step's
 * stamp, and each binding's build record holds their hash.
 */
export const NATIVE_SOURCES = [
	"Cargo.toml",
	"Cargo.lock",
	"rust-toolchain.toml",
	".cargo",
	"crates",
	"packages/natives/scripts",
	"packages/natives/package.json",
];
