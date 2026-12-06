// Asks the installed cargo whether the Rust flags the native build sets win over a builder's own: a cargo
// configuration above the checkout or in ~/.cargo, RUSTFLAGS and CARGO_ENCODED_RUSTFLAGS. A binding built with someone's
// target-cpu=native runs only on CPUs like theirs, so a release archive must never get one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pinnedRustEnv } from "../packages/natives/scripts/binding-record.ts";

test("cargo builds with the native build's Rust flags, not the builder's own cargo configuration or environment", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "atomic-rust-flags-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const host = /^host: (\S+)$/mu.exec(spawnSync("rustc", ["-vV"], { encoding: "utf8" }).stdout ?? "")?.[1];
	assert.ok(host, "rustc is on PATH");
	// The builder's own configuration, in a directory above the crate, as ~/.cargo/config.toml is above a checkout.
	mkdirSync(join(directory, ".cargo"));
	writeFileSync(
		join(directory, ".cargo", "config.toml"),
		`[build]\nrustflags = ["--cfg", "personal_build"]\n[target.${host}]\nrustflags = ["--cfg", "personal_target"]\n`,
	);
	const crate = join(directory, "probe");
	mkdirSync(join(crate, "src"), { recursive: true });
	writeFileSync(
		join(crate, "Cargo.toml"),
		'[package]\nname = "rust-flags-probe"\nversion = "0.0.0"\nedition = "2021"\n\n[workspace]\n',
	);
	// Prints the `--cfg` names it was built with.
	writeFileSync(
		join(crate, "src", "main.rs"),
		`fn main() {
    let names = [
        ("personal_build", cfg!(personal_build)),
        ("personal_target", cfg!(personal_target)),
        ("personal_env", cfg!(personal_env)),
        ("pinned", cfg!(pinned)),
    ];
    let seen: Vec<&str> = names.iter().filter(|(_, on)| *on).map(|(name, _)| *name).collect();
    println!("{}", if seen.is_empty() { "none".to_string() } else { seen.join(",") });
}
`,
	);
	const builtWith = (env) => {
		const result = spawnSync("cargo", ["run", "--quiet", "--target", host], {
			cwd: crate,
			encoding: "utf8",
			env: { ...env, CARGO_TARGET_DIR: join(directory, "target") },
		});
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	const builder = { ...process.env };
	delete builder.RUSTFLAGS;
	delete builder.CARGO_ENCODED_RUSTFLAGS;
	// The probe sees each of the builder's own sources of flags.
	assert.equal(builtWith(builder), "personal_target");
	assert.equal(builtWith({ ...builder, RUSTFLAGS: "--cfg personal_env" }), "personal_env");
	assert.equal(builtWith({ ...builder, CARGO_ENCODED_RUSTFLAGS: "--cfg\x1fpersonal_env" }), "personal_env");

	const everything = { ...builder, RUSTFLAGS: "--cfg personal_env", CARGO_ENCODED_RUSTFLAGS: "--cfg\x1fpersonal_env" };
	assert.equal(builtWith(pinnedRustEnv(everything, ["--cfg", "pinned"])), "pinned");
	// No flags for the target, as on Linux: still none of the builder's.
	assert.equal(builtWith(pinnedRustEnv(everything, [])), "none");
});

test("on Windows, the Rust flag variables go in every spelling before RUSTFLAGS is set", () => {
	// Windows matches a variable's name in any case and keeps the spelling it was set with.
	const env = { Path: "C:\\bin", Cargo_Encoded_Rustflags: "-Ctarget-cpu=native", rustflags: "-C target-cpu=native" };
	assert.deepEqual(pinnedRustEnv(env, ["-C", "target-feature=+crt-static"], "win32"), {
		Path: "C:\\bin",
		RUSTFLAGS: "-C target-feature=+crt-static",
	});
	// Elsewhere names are case-sensitive: cargo reads only the exact ones.
	assert.deepEqual(pinnedRustEnv({ ...env, CARGO_ENCODED_RUSTFLAGS: "-Ctarget-cpu=native" }, [], "linux"), {
		...env,
		RUSTFLAGS: "",
	});
});
