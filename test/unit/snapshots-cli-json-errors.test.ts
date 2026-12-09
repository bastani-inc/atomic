import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";

const roots: string[] = [];
afterEach(() => {
	while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

const DOCS = join(import.meta.dirname, "../../packages/coding-agent/docs");

/** The codes a Markdown table in `doc` lists in its first column, between the headings `from` and `to`. */
function tableCodes(doc: string, from: string, to: string): string[] {
	const text = readFileSync(join(DOCS, doc), "utf8");
	const table = text.slice(text.indexOf(from), text.indexOf(to, text.indexOf(from)));
	return [...table.matchAll(/^\| `([a-z-]+)` \|/gmu)].map((match) => match[1]!);
}

/**
 * The codes the docs give an error: every `SnapshotError` code the reference's table lists, every storage error code
 * the storage guide's table lists, and the CLI's own `usage` and `error`, which the CLI reference names.
 */
function documentedCodes(): ReadonlySet<string> {
	const codes = tableCodes("worktree-snapshots/reference.md", "## `SnapshotError` codes", "## Storage layout");
	assert.ok(codes.length > 30, "the reference lists the SnapshotError codes");
	const storageCodes = tableCodes(
		"worktree-snapshots/cloud-storage.md",
		"## Troubleshoot storage errors",
		"## What's next",
	);
	assert.ok(
		storageCodes.includes("conditional-delete-unsupported"),
		"the storage guide lists the storage error codes",
	);
	const cli = readFileSync(join(DOCS, "reference/cli.md"), "utf8");
	const jsonErrorsStart = cli.indexOf("`--json` error format");
	assert.ok(jsonErrorsStart !== -1, "the CLI reference documents the --json error format");
	const jsonErrorsEnd = cli.indexOf("### Host commands", jsonErrorsStart);
	const jsonErrors = jsonErrorsEnd === -1 ? cli.slice(jsonErrorsStart) : cli.slice(jsonErrorsStart, jsonErrorsEnd);
	for (const own of ["usage", "error"]) assert.ok(jsonErrors.includes(`\`${own}\``), `the CLI reference names ${own}`);
	return new Set([...codes, ...storageCodes, "usage", "error"]);
}

/** A machine with an empty store, set only by environment variables and flags, as a host runs commands. */
function machine() {
	const root = mkdtempSync(join(tmpdir(), "atomic-json-errors-"));
	roots.push(root);
	const store = join(root, "store");
	mkdirSync(store);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const env = {
		ATOMIC_SNAPSHOTS: "1",
		ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags",
		ATOMIC_SNAPSHOTS_STORAGE: pathToFileURL(store).href,
		ATOMIC_SNAPSHOTS_IMAGE_DIR: join(root, "images"),
		ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: join(root, "bases"),
	};
	const run = async (args: string[], extraEnv: Record<string, string> = {}) => {
		const out: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd: root,
			agentDir,
			env: { ...env, ...extraEnv },
			stdout: (line) => out.push(line),
			stderr: () => {},
			signals: { on() {}, off() {} },
			confirm: async () => false,
		});
		return { code, out };
	};
	return { root, run };
}

describe("every --json error has the same fields", () => {
	test("a usage mistake, a failed command and a failed save, restore or rollback all print code, message and retryable", async () => {
		const m = machine();
		const documented = documentedCodes();
		const folder = (name: string) => join(m.root, name);
		const base = `base-${"0".repeat(32)}`;
		const cases: { readonly name: string; readonly args: string[]; readonly env?: Record<string, string> }[] = [
			{ name: "usage mistake", args: ["host", "save", "--bogus", "--json"] },
			{ name: "usage mistake as a result line", args: ["host", "save", "--bogus", "--json", "--json-events"] },
			{
				name: "storage URL that isn't valid",
				args: ["list", "--chain", "c", "--json"],
				env: { ATOMIC_SNAPSHOTS_STORAGE: "nope://x" },
			},
			{ name: "save report", args: ["save", "--worktree", folder("not-set-up"), "--chain", "c", "--json"] },
			{
				name: "save result line",
				args: ["host", "save", "--worktree", folder("not-set-up"), "--chain", "c", "--json-events"],
			},
			{ name: "restore", args: ["restore", "--chain", "c", "--into", folder("r"), "--json"] },
			{ name: "rollback report", args: ["rollback", "--chain", "c", "--generation", "1", "--json"] },
			{ name: "host init", args: ["host", "init", "--base", base, "--worktree", folder("i"), "--json"] },
			{
				name: "host fork",
				args: [
					"host",
					"fork",
					"--from-chain",
					"c",
					"--from-storage",
					pathToFileURL(folder("store")).href,
					"--into",
					folder("f"),
					"--json",
				],
			},
			{
				name: "host fetch",
				args: [
					"host",
					"fetch",
					base,
					"--expect-raw-sha256",
					"0".repeat(64),
					"--output",
					folder("fetched.img"),
					"--json",
				],
			},
			{ name: "host detach without a helper", args: ["host", "detach", "--image", folder("x.img"), "--json"] },
		];
		for (const { name, args, env } of cases) {
			const { code, out } = await m.run(args, env);
			assert.notEqual(code, 0, `${name} fails: ${out.join("\n")}`);
			const lines = args.includes("--json-events") ? out : [out.join("\n")];
			const printed = JSON.parse(lines.at(-1)!) as { readonly error?: Record<string, unknown> };
			assert.ok(printed.error, `${name} prints an error: ${out.join("\n")}`);
			assert.deepEqual(
				Object.keys(printed.error).sort(),
				["code", "message", "retryable"],
				`${name}: ${out.join("\n")}`,
			);
			assert.equal(typeof printed.error.retryable, "boolean", name);
			assert.ok(documented.has(String(printed.error.code)), `${name}: "${printed.error.code}" is a documented code`);
		}
	});

	test("a restore or rollback that ends without restoring, with no error of its own, reports one named by why it ended", async () => {
		const m = machine();
		const cases = [
			["restore", "--no-snapshots", "--chain", "c", "--into", join(m.root, "r"), "--json"],
			["rollback", "--no-snapshots", "--chain", "c", "--generation", "1", "--json"],
		];
		for (const args of cases) {
			const { code, out } = await m.run(args);
			assert.equal(code, 1, args.join(" "));
			const printed = JSON.parse(out.join("\n")) as {
				readonly status: string;
				readonly why: string;
				readonly message: string;
				readonly error: Record<string, unknown>;
			};
			assert.equal(printed.status, "conversation-only", args.join(" "));
			assert.equal(printed.why, "snapshots-off", args.join(" "));
			assert.deepEqual(
				printed.error,
				{ code: "snapshots-off", message: printed.message, retryable: false },
				args.join(" "),
			);
			assert.ok(documentedCodes().has(String(printed.error.code)), args.join(" "));
		}
	});
});
