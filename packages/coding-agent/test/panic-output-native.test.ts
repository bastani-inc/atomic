import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "vitest";

type NativeBinding = typeof import("@bastani/atomic-natives");

const requireNativeBinding = process.env.ATOMIC_REQUIRE_NATIVE_BINDING_SMOKE === "1";
let binding: NativeBinding | undefined;
let loadError: Error | undefined;
try {
	binding = createRequire(import.meta.url)("@bastani/atomic-natives") as NativeBinding;
} catch (error) {
	loadError = error instanceof Error ? error : new Error(String(error));
}

// No export panics on purpose, so the routing of real panics is tested in crates/atomic-natives/src/panic_output.rs.
describe("native panic output", () => {
	it.skipIf(!requireNativeBinding && !binding)(
		"switches between stderr and buffer by name and takes nothing when nothing panicked (#6977)",
		() => {
			if (!binding) throw loadError ?? new Error("Native binding is required but unavailable");
			const native = binding;
			try {
				native.setPanicOutput("buffer");
				assert.deepEqual(native.takePanicMessages(), []);
				assert.throws(() => native.setPanicOutput("terminal" as never));
			} finally {
				native.setPanicOutput("stderr");
			}
			assert.deepEqual(native.takePanicMessages(), []);
		},
	);
});
