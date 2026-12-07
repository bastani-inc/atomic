import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const PACKAGES = fileURLToPath(new URL("../..", import.meta.url));

/**
 * Every file of Atomic's packages that starts processes itself, and what those processes get:
 * - `tool`: a program Atomic runs for something other than itself (a helper, git, an MCP server, an editor). It
 *   gets Atomic's environment without Atomic's own credentials, through `createChildProcessEnvironment`,
 *   `removeAtomicCredentials` or the TUI's `childProcessEnvironment`.
 * - `atomic`: one of Atomic's own processes that uses them (its engine, an RPC client, a relaunch of itself, its
 *   Intercom broker), which keeps the credentials. Atomic's helpers that don't, such as the compile-cache warmup and
 *   the startup prefetch, are `tool`s.
 * - `types`: imports only types.
 * A new file that starts processes fails this test until it is listed here, with its processes' environment built
 * the way its kind says.
 */
const SPAWN_SITES: Record<string, "tool" | "atomic" | "types"> = {
	"coding-agent/src/bun/internal-intercom-broker.ts": "atomic",
	"coding-agent/src/core/event-subscriptions/sources.ts": "tool",
	"coding-agent/src/core/footer-data-provider.ts": "tool",
	"coding-agent/src/core/package-manager-command.ts": "types",
	"coding-agent/src/core/package-manager.ts": "types",
	"coding-agent/src/core/process-descendants.ts": "tool",
	"coding-agent/src/core/process-start-token.ts": "tool",
	"coding-agent/src/core/resolve-config-value.ts": "tool",
	"coding-agent/src/core/resume/blueprint/build-lock.ts": "tool",
	"coding-agent/src/core/resume/blueprint/envrc.ts": "tool",
	"coding-agent/src/core/resume/blueprint/process.ts": "tool",
	"coding-agent/src/core/resume/git.ts": "tool",
	"coding-agent/src/core/snapshots/image-platform.ts": "tool",
	"coding-agent/src/core/snapshots/private-state.ts": "tool",
	"coding-agent/src/core/storage/session/released-history-files.ts": "tool",
	"coding-agent/src/core/tools/search-native.ts": "tool",
	"coding-agent/src/core/tools/windows-directory-security.ts": "tool",
	"coding-agent/src/extensions/herdr/transport.ts": "tool",
	"coding-agent/src/extensions/mcp/client/transports/stdio.ts": "tool",
	"coding-agent/src/modes/interactive-engine/engine-prewarm.ts": "atomic",
	"coding-agent/src/modes/interactive/components/session-selector-delete.ts": "tool",
	"coding-agent/src/modes/interactive/external-editor.ts": "tool",
	"coding-agent/src/modes/interactive/interactive-mode-deps.ts": "types",
	"coding-agent/src/modes/rpc/rpc-client-process.ts": "atomic",
	"coding-agent/src/modes/rpc/rpc-client.ts": "types",
	"coding-agent/src/utils/child-process.ts": "tool",
	"coding-agent/src/utils/clipboard-image.ts": "tool",
	"coding-agent/src/utils/clipboard.ts": "tool",
	"coding-agent/src/utils/compile-cache-warmup-host.ts": "tool",
	"coding-agent/src/utils/heap-relaunch.ts": "atomic",
	"coding-agent/src/utils/host-spawn.ts": "tool",
	"coding-agent/src/utils/open-browser.ts": "tool",
	"coding-agent/src/utils/shell.ts": "tool",
	"coding-agent/src/utils/startup-prefetch.ts": "tool",
	"coding-agent/src/utils/tools-manager.ts": "tool",
	"coding-agent/src/utils/version-probe.ts": "tool",
	"subagents/src/agents/skills-paths.ts": "tool",
	"subagents/src/intercom/intercom-bridge.ts": "tool",
	"subagents/src/runs/shared/worktree.ts": "tool",
	"tui/src/autocomplete.ts": "tool",
	"tui/src/terminal-image.ts": "tool",
};

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
		return entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") ? [path] : [];
	});
}

const STARTS_PROCESSES = /\bfrom\s+"(?:node:)?child_process"|\bfrom\s+"cross-spawn"|\bBun\.spawn(?:Sync)?\(/;

test("every file that starts processes is listed with what its processes get", () => {
	const found = readdirSync(PACKAGES, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.flatMap((entry) => {
			const src = join(PACKAGES, entry.name, "src");
			try {
				return sourceFiles(src);
			} catch {
				return [];
			}
		})
		.filter((path) => STARTS_PROCESSES.test(readFileSync(path, "utf8")))
		.map((path) => relative(PACKAGES, path).replaceAll("\\", "/"))
		.sort();

	assert.deepEqual(found, Object.keys(SPAWN_SITES).sort());
});
