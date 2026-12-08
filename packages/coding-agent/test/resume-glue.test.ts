import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import { useTemporaryAgentDir } from "../../../test/helpers/temporary-agent-dir.js";
import { getBinDir } from "../src/config.ts";
import { STORAGE_JOIN_COMMAND } from "../src/core/agent-rehydrate-errors.ts";
import { mapPathForCwd, withWorktreeRootMappings } from "../src/core/resume/path-mapping.ts";
import { StorageAdapterLoadError, StorageTransientError, StorageUnavailableError } from "../src/core/storage/errors.js";
import { resetStorageHomeCacheForTests } from "../src/core/storage/file-identity.js";
import type { StorageSelection } from "../src/core/storage/provider.js";
import { inMemorySecret, POSTGRES_ADAPTER_PACKAGE } from "../src/core/storage/selection.js";
import { GitUnavailableError, isGitUnavailableError } from "../src/core/workspace/errors.ts";
import {
	checkResumeStoragePreconditions,
	findResumeError,
	isResumeCatalogUnavailableError,
	isResumeError,
	isResumeNotFoundError,
	isResumePreconditionError,
	isRetryableResumeError,
	ResumeCatalogUnavailableError,
	ResumeError,
	ResumeNotFoundError,
	ResumePreconditionError,
	type ResumePreconditionProblem,
	type ResumePreflightIo,
	rehydrateResumeError,
	resumeLookupError,
	resumeNotFoundError,
	serializeResumeError,
	storagePreconditionProblems,
} from "../src/index.ts";
import { GitProvisionTimeoutError } from "../src/utils/git-errors.ts";

useTemporaryAgentDir();

function gitUnavailable(): GitUnavailableError {
	return new GitUnavailableError({
		code: "not-installed",
		platform: "linux",
		arch: "x64",
		installDir: "/home/u/.atomic/agent/bin/git",
		installCommand: "sudo apt-get install git",
	});
}

const PROBLEM: ResumePreconditionProblem = {
	code: "git-unavailable",
	subject: "git (git)",
	why: "the snapshot must be restored",
	fix: "Install Git with `sudo apt-get install git`, then retry.",
};

const CATALOG_FIELDS = { subject: "session", id: null, storage: "postgres", phase: "catalog-lookup" } as const;

describe("resume error family (#4329)", () => {
	test("every concrete error is a ResumeError with its stable code and a hint embedded once in the message", () => {
		const errors: ResumeError[] = [
			new ResumeNotFoundError({ subject: "session", id: "s1", reason: "shared-miss", storage: "postgres" }),
			new ResumePreconditionError({ entryPoint: "cli", problems: [PROBLEM] }),
			new ResumeCatalogUnavailableError(CATALOG_FIELDS),
		];
		assert.deepEqual(
			errors.map((error) => [error.name, error.code, error.retryable]),
			[
				["ResumeNotFoundError", "not-found", false],
				["ResumePreconditionError", "preconditions-unmet", false],
				["ResumeCatalogUnavailableError", "catalog-unavailable", true],
			],
		);
		for (const error of errors) {
			assert.ok(error instanceof ResumeError);
			assert.ok(isResumeError(error));
			assert.ok(error.hint.length > 0);
			assert.ok(error.message.endsWith(`(${error.code}). ${error.hint}`));
		}
	});

	test("the not-found message for a local-only node names the join command", () => {
		const error = new ResumeNotFoundError({
			subject: "session",
			id: "abc",
			reason: "local-storage-not-joined",
			storage: "node-sqlite at /home/u/.atomic/workflows/journal.sqlite",
		});
		assert.equal(
			error.message,
			"No session found matching 'abc': this node uses local-only storage (node-sqlite at /home/u/.atomic/workflows/journal.sqlite) and is not joined to the shared storage where other nodes record their work (not-found). Join this node's sessions to the shared storage with `atomic storage join <postgres-url> --password-file <path>`, then resume again.",
		);
		assert.equal(
			error.hint,
			"Join this node's sessions to the shared storage with `atomic storage join <postgres-url> --password-file <path>`, then resume again.",
		);
		assert.deepEqual(error.fields, {
			subject: "session",
			id: "abc",
			reason: "local-storage-not-joined",
			storage: "node-sqlite at /home/u/.atomic/workflows/journal.sqlite",
		});
	});

	test("a shared-storage miss points at storage status, not at joining", () => {
		const error = new ResumeNotFoundError({
			subject: "session",
			id: "s1",
			reason: "shared-miss",
			storage: "postgres",
		});
		assert.ok(error.message.startsWith("No session found matching 's1' in the shared storage (postgres)"));
		assert.match(error.hint, /atomic storage status/);
		assert.doesNotMatch(error.hint, /team join/);
	});

	test("a precondition error lists every problem and joins every fix in the hint", () => {
		const second: ResumePreconditionProblem = {
			code: "credential-missing",
			subject: "environment variable TEAM_TOKEN",
			why: "it is not set",
			fix: "Set TEAM_TOKEN.",
		};
		const error = new ResumePreconditionError({ entryPoint: "switch-session", problems: [PROBLEM, second] });
		assert.equal(error.entryPoint, "switch-session");
		assert.deepEqual(error.problems, [PROBLEM, second]);
		assert.equal(error.hint, `${PROBLEM.fix} Then: ${second.fix}`);
		assert.match(
			error.message,
			/git \(git\) \(git-unavailable\): the snapshot must be restored; environment variable TEAM_TOKEN \(credential-missing\): it is not set/,
		);
		assert.throws(() => new ResumePreconditionError({ entryPoint: "cli", problems: [] }), RangeError);
	});

	test("a precondition problem names its checkout, survives a process boundary and shares one fix in the hint (#4584)", () => {
		const git: ResumePreconditionProblem = {
			code: "git-unavailable",
			subject: "Git for /work/a (the checkout the session runs in)",
			why: "restoring /work/a needs Git",
			fix: "Install Git, then resume again.",
			checkout: "/work/a",
		};
		const error = new ResumePreconditionError({
			entryPoint: "cli",
			problems: [git, { ...git, subject: "Git for /work/b", checkout: "/work/b" }, PROBLEM],
		});
		assert.deepEqual(
			error.problems.map((problem) => problem.checkout),
			["/work/a", "/work/b", undefined],
		);
		assert.equal(error.hint, `${git.fix} Then: ${PROBLEM.fix}`);
		const copy = rehydrateResumeError(JSON.parse(JSON.stringify(serializeResumeError(error))));
		assert.ok(isResumePreconditionError(copy));
		assert.deepEqual(
			copy.problems.map((problem) => problem.checkout),
			["/work/a", "/work/b", undefined],
		);
		assert.deepEqual(copy.fields, error.fields);
	});

	test("guards accept structural copies from other realms and reject mismatched names or codes", () => {
		const plain = { name: "ResumeNotFoundError", code: "not-found", message: "x" };
		assert.ok(isResumeNotFoundError(plain));
		assert.ok(isResumeError(plain));
		assert.equal(isResumePreconditionError(plain), false);
		assert.equal(isResumeNotFoundError({ name: "ResumeNotFoundError", code: "preconditions-unmet" }), false);
		assert.equal(isResumeError({ name: "OtherError", code: "not-found" }), false);
		assert.equal(isResumeError({ name: "ResumeError", code: "unknown" }), false);
		assert.equal(isResumeError({ name: "ResumeNotFoundError" }), false);
		assert.equal(isResumeError({ code: "not-found" }), false);
		assert.equal(isResumeError(null), false);
		assert.equal(isResumeError("ResumeNotFoundError"), false);
		assert.ok(
			isResumeCatalogUnavailableError({ name: "ResumeCatalogUnavailableError", code: "catalog-unavailable" }),
		);
		assert.ok(isResumePreconditionError({ name: "ResumePreconditionError", code: "preconditions-unmet" }));
	});

	test("findResumeError walks the cause chain at most eight levels below the error", () => {
		const error = new ResumeNotFoundError({
			subject: "session",
			id: "r",
			reason: "shared-miss",
			storage: "postgres",
		});
		let chain: Error = error;
		for (let depth = 0; depth < 8; depth++) chain = new Error(`wrap ${depth}`, { cause: chain });
		assert.equal(findResumeError(chain), error);
		assert.equal(findResumeError(new Error("deeper", { cause: chain })), undefined);
		assert.equal(findResumeError(chain, isResumePreconditionError), undefined);
		assert.equal(findResumeError(undefined), undefined);
	});

	test("serialize and rehydrate keep class, code, hint, fields and the cause chain", () => {
		const cause = new Error("spawn ENOENT");
		const originals: ResumeError[] = [
			new ResumeNotFoundError(
				{ subject: "session", id: "r", reason: "local-storage-not-joined", storage: "memory at :memory:" },
				cause,
			),
			new ResumePreconditionError({ entryPoint: "switch-session", problems: [PROBLEM] }),
			new ResumeCatalogUnavailableError(CATALOG_FIELDS),
		];
		for (const original of originals) {
			const copy = rehydrateResumeError(JSON.parse(JSON.stringify(serializeResumeError(original))));
			assert.equal(copy.constructor, original.constructor);
			assert.ok(isResumeError(copy));
			assert.equal(copy.message, original.message);
			assert.equal(copy.code, original.code);
			assert.equal(copy.hint, original.hint);
			assert.equal(copy.retryable, original.retryable);
			assert.deepEqual(copy.fields, original.fields);
		}
		const withCause = rehydrateResumeError(serializeResumeError(originals[0]!));
		assert.equal((withCause.cause as Error).message, "spawn ENOENT");
		assert.equal((withCause.cause as Error).name, "Error");
		const relayedCause = new TypeError("relayed");
		assert.equal(rehydrateResumeError(serializeResumeError(originals[1]!), relayedCause).cause, relayedCause);
	});

	test("an unknown resume error name rehydrates into the base class keeping name, code, hint and retryable", () => {
		const form = {
			name: "ResumeFutureError",
			code: "future-code",
			message: "m",
			hint: "h",
			retryable: true,
			fields: {},
		};
		const copy = rehydrateResumeError(form);
		assert.ok(copy instanceof ResumeError);
		assert.equal(copy.name, "ResumeFutureError");
		assert.equal(copy.code, "future-code");
		assert.equal(copy.hint, "h");
		assert.equal(copy.retryable, true);
		const mismatched = rehydrateResumeError({ ...form, name: "ResumeNotFoundError", code: "preconditions-unmet" });
		assert.equal(mismatched instanceof ResumeNotFoundError, false);
		assert.ok(mismatched instanceof ResumeError);
		const base = rehydrateResumeError({ ...form, name: "ResumeError", code: "not-found" });
		assert.equal(base.constructor, ResumeError);
	});

	test("serialization bounds the cause chain to five levels and drops stack traces", () => {
		let cause: Error = new Error("root");
		for (let depth = 0; depth < 6; depth++) cause = new Error(`level ${depth}`, { cause });
		let serialized = serializeResumeError(
			new ResumePreconditionError({ entryPoint: "cli", problems: [PROBLEM] }, cause),
		).cause;
		let depth = 0;
		while (serialized) {
			assert.equal("stack" in serialized, false);
			serialized = serialized.cause;
			depth++;
		}
		assert.equal(depth, 5);
	});
});

describe("resume catalog lookups that cannot reach storage (#4329)", () => {
	test("an unreachable store during the lookup becomes a retryable typed error that keeps the cause", () => {
		const cause = new StorageTransientError(
			{ adapter: "postgres", location: "https://db?authToken=s" },
			{ code: "connection-refused", outcome: "not-applied", attempts: 1 },
			new Error("ECONNREFUSED"),
		);
		const error = resumeLookupError(cause, "session", "abc");
		assert.ok(error instanceof ResumeCatalogUnavailableError);
		assert.equal(error.code, "catalog-unavailable");
		assert.equal(error.retryable, true);
		assert.equal(error.phase, "catalog-lookup");
		assert.equal(error.storage, "postgres");
		assert.equal(error.cause, cause);
		assert.ok(isRetryableResumeError(error));
		assert.ok(isRetryableResumeError(new Error("wrapped", { cause: error })));
		assert.equal(
			error.message,
			"Cannot look up the session abc: the storage (postgres) could not be reached (catalog-unavailable). Check that this node can reach the shared storage (`atomic storage status`), then resume again; nothing was changed.",
		);
		assert.doesNotMatch(error.message, /authToken/);
	});

	test("a network that cannot reach the storage is a retryable lookup failure even when the adapter does not call it transient", () => {
		const route = Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" });
		const unreachable = new StorageUnavailableError(
			{ adapter: "postgres", location: "remote" },
			new Error("fetch failed", { cause: route }),
		);
		const error = resumeLookupError(unreachable, "run", "r");
		assert.ok(error instanceof ResumeCatalogUnavailableError);
		assert.equal(error.cause, unreachable);
		assert.equal(error.retryable, true);
	});

	test("a network code is looked for eight causes deep below the storage failure and no deeper", () => {
		const failureWithCodeAt = (depth: number) => {
			let cause: Error = Object.assign(new Error("connect EHOSTUNREACH"), { code: "EHOSTUNREACH" });
			for (let level = 1; level < depth; level++) cause = new Error(`wrapped ${level}`, { cause });
			return new StorageUnavailableError({ adapter: "postgres", location: "remote" }, cause);
		};
		assert.ok(resumeLookupError(failureWithCodeAt(8), "run", "r") instanceof ResumeCatalogUnavailableError);
		const tooDeep = failureWithCodeAt(9);
		assert.equal(resumeLookupError(tooDeep, "run", "r"), tooDeep);
	});

	test("a picker lookup has no id, and other failures pass through unchanged", () => {
		const cause = new StorageTransientError(
			{ adapter: "node-sqlite", location: "/x" },
			{ code: "connection-lost", outcome: "unknown", attempts: 1 },
		);
		const picker = resumeLookupError(cause, "session", null) as ResumeCatalogUnavailableError;
		assert.match(picker.message, /^Cannot look up the session: the storage \(node-sqlite\)/);
		const missingToken = new StorageUnavailableError(
			{ adapter: "@bastani/atomic-storage-postgres", location: "team-token" },
			Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
		);
		assert.equal(resumeLookupError(missingToken, "run", "r"), missingToken);
		const other = new TypeError("bug");
		assert.equal(resumeLookupError(other, "session", "abc"), other);
		assert.equal(isRetryableResumeError(other), false);
		assert.equal(
			isRetryableResumeError(
				new ResumeNotFoundError({ subject: "session", id: "r", reason: "shared-miss", storage: "postgres" }),
			),
			false,
		);
	});

	test("the catalog error crosses process boundaries intact", () => {
		const original = new ResumeCatalogUnavailableError({
			subject: "session",
			id: null,
			storage: "postgres",
			phase: "catalog-lookup",
		});
		const copy = rehydrateResumeError(JSON.parse(JSON.stringify(serializeResumeError(original))));
		assert.ok(copy instanceof ResumeCatalogUnavailableError);
		assert.ok(isResumeCatalogUnavailableError(copy));
		assert.equal((copy as ResumeCatalogUnavailableError).retryable, true);
		assert.deepEqual((copy as ResumeCatalogUnavailableError).fields, original.fields);
		assert.ok(
			isResumeCatalogUnavailableError({ name: "ResumeCatalogUnavailableError", code: "catalog-unavailable" }),
		);
	});
});

describe("resume not-found classification (#4329)", () => {
	test("built-in local adapters are local-only and named with their location", () => {
		for (const adapter of ["node-sqlite", "jsonl", "memory"]) {
			const error = resumeNotFoundError("id", { adapter, location: "/x" });
			assert.equal(error.reason, "local-storage-not-joined");
			assert.equal(error.storage, `${adapter} at /x`);
		}
	});

	test("a shared adapter miss never exposes the storage location", () => {
		const error = resumeNotFoundError("s", {
			adapter: "postgres",
			location: "https://db.example?authToken=s",
		});
		assert.equal(error.reason, "shared-miss");
		assert.equal(error.storage, "postgres");
		assert.equal(error.subject, "session");
		assert.doesNotMatch(error.message, /authToken|db\.example/);
	});
});

class CountingIo implements ResumePreflightIo {
	readonly calls: string[] = [];
	readonly missingModules = new Set<string>();
	readonly files = new Map<string, string | NodeJS.ErrnoException>();
	readonly variables = new Map<string, string>();
	gitError: GitUnavailableError | undefined;
	thrown: Error | undefined;

	async loadAdapter(module: string): Promise<void> {
		this.calls.push(`load:${module}`);
		if (this.thrown) throw this.thrown;
		if (this.missingModules.has(module)) throw new StorageAdapterLoadError(module, new Error("Cannot find module"));
	}
	async readText(path: string): Promise<string> {
		this.calls.push(`read:${path}`);
		const value = this.files.get(path);
		if (value === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		if (value instanceof Error) throw value;
		return value;
	}
	env(name: string): string | undefined {
		this.calls.push(`env:${name}`);
		return this.variables.get(name);
	}
	async probeGit(): Promise<GitUnavailableError | undefined> {
		this.calls.push("git");
		return this.gitError;
	}
}

/** The most I/O operations one storage preflight may perform per adapter selection: one load and one read per secret. */
const MAX_OPERATIONS_PER_SELECTION = 1;

describe("resume storage preconditions (#4329)", () => {
	const agentDir = "/home/u/.atomic/agent";
	let prevHome: string | undefined;
	let prevUserProfile: string | undefined;
	beforeEach(() => {
		prevHome = process.env.HOME;
		prevUserProfile = process.env.USERPROFILE;
		process.env.HOME = "/home/u";
		process.env.USERPROFILE = "/home/u";
		resetStorageHomeCacheForTests();
	});
	afterEach(() => {
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		if (prevUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = prevUserProfile;
		resetStorageHomeCacheForTests();
	});
	const shared = (secrets?: Extract<StorageSelection, { kind: "adapter" }>["secrets"]): StorageSelection => ({
		kind: "adapter",
		module: POSTGRES_ADAPTER_PACKAGE,
		options: { url: "https://db" },
		...(secrets ? { secrets } : {}),
	});

	test("a secret held in this process's memory needs no check and costs no I/O", async () => {
		const io = new CountingIo();
		const problems = await storagePreconditionProblems(
			[{ domain: "sessions", selection: shared({ authToken: inMemorySecret("in-memory-token") }) }],
			agentDir,
			io,
		);
		assert.deepEqual(problems, []);
		assert.deepEqual(io.calls, [`load:${POSTGRES_ADAPTER_PACKAGE}`]);
	});

	test("local selections need nothing and cost no I/O", async () => {
		const io = new CountingIo();
		const problems = await storagePreconditionProblems(
			[
				{ domain: "sessions", selection: { kind: "sqlite", path: "/x.sqlite" } },
				{ domain: "sessions", selection: { kind: "jsonl", dir: "/x" } },
				{ domain: "sessions", selection: { kind: "memory" } },
			],
			agentDir,
			io,
		);
		assert.deepEqual(problems, []);
		assert.deepEqual(io.calls, []);
	});

	test("a missing adapter, an unset variable and a missing token file are reported together in one pass", async () => {
		const io = new CountingIo();
		io.missingModules.add(POSTGRES_ADAPTER_PACKAGE);
		const selection = shared({ authToken: { file: "agent/team-token" }, other: { env: "TEAM_TOKEN" } });
		await assert.rejects(
			checkResumeStoragePreconditions("cli", [{ domain: "sessions", selection }], agentDir, io),
			(error: unknown) => {
				assert.ok(error instanceof ResumePreconditionError);
				assert.equal(error.code, "preconditions-unmet");
				assert.equal(error.entryPoint, "cli");
				assert.deepEqual(
					error.problems.map((problem) => [problem.code, problem.subject]),
					[
						["adapter-not-installed", `storage adapter ${POSTGRES_ADAPTER_PACKAGE}`],
						["credential-missing", `token file ${join("/home/u/.atomic", "agent/team-token")}`],
						["credential-missing", "environment variable TEAM_TOKEN"],
					],
				);
				assert.match(error.hint, /atomic install npm:@bastani\/atomic-storage-postgres/);
				assert.match(error.hint, /atomic storage join <postgres-url> --password-file <path>/);
				return true;
			},
		);
		assert.deepEqual(io.calls, [
			`load:${POSTGRES_ADAPTER_PACKAGE}`,
			`read:${join("/home/u/.atomic", "agent/team-token")}`,
			"env:TEAM_TOKEN",
		]);
		assert.ok(io.calls.length <= MAX_OPERATIONS_PER_SELECTION + 2);

		const customIo = new CountingIo();
		const customProblems = await storagePreconditionProblems(
			[{ domain: "sessions", selection: shared({ authToken: { file: "team-token" } }) }],
			"/srv/node-a",
			customIo,
		);
		assert.deepEqual(
			customProblems.map((problem) => [problem.code, problem.subject]),
			[["credential-missing", `token file ${join("/srv/node-a", "team-token")}`]],
		);
	});

	test("secret values never appear in problems", async () => {
		const io = new CountingIo();
		io.files.set("/abs/token", "   \n");
		io.variables.set("EMPTY_TOKEN", "");
		io.variables.set("GOOD_TOKEN", "secret-value-123");
		const problems = await storagePreconditionProblems(
			[
				{
					domain: "sessions",
					selection: shared({
						a: { file: "/abs/token" },
						b: { env: "EMPTY_TOKEN" },
						c: { env: "GOOD_TOKEN" },
					}),
				},
			],
			agentDir,
			io,
		);
		assert.deepEqual(
			problems.map((problem) => [problem.code, problem.subject]),
			[
				["credential-missing", "token file /abs/token"],
				["credential-missing", "environment variable EMPTY_TOKEN"],
			],
		);
		assert.match(problems[0]!.why, /is empty/);
		assert.match(problems[1]!.why, /is empty/);
		assert.doesNotMatch(JSON.stringify(problems), /secret-value-123/);
	});

	test("an unreadable token file names the file and the error code, not the content", async () => {
		const io = new CountingIo();
		io.files.set("/abs/token", Object.assign(new Error("EACCES"), { code: "EACCES" }));
		const [problem] = await storagePreconditionProblems(
			[{ domain: "sessions", selection: shared({ authToken: { file: "/abs/token" } }) }],
			agentDir,
			io,
		);
		assert.equal(problem?.code, "credential-unreadable");
		assert.match(problem!.why, /\(EACCES\)/);
		assert.match(problem!.fix, /mode 600/);
	});

	test("each adapter loads once and each secret is read once across targets", async () => {
		const io = new CountingIo();
		io.variables.set("TOKEN", "t");
		const selection = shared({ authToken: { env: "TOKEN" } });
		const problems = await storagePreconditionProblems(
			[
				{ domain: "sessions", selection },
				{ domain: "sessions", selection },
			],
			agentDir,
			io,
		);
		assert.deepEqual(problems, []);
		assert.deepEqual(io.calls, [`load:${POSTGRES_ADAPTER_PACKAGE}`, "env:TOKEN"]);
	});

	test("an adapter given by path is fixed by making it loadable, and by package name by installing it", async () => {
		const io = new CountingIo();
		io.missingModules.add("./adapters/custom.mjs");
		io.missingModules.add("@acme/storage");
		const problems = await storagePreconditionProblems(
			[
				{ domain: "sessions", selection: { kind: "adapter", module: "./adapters/custom.mjs" } },
				{ domain: "sessions", selection: { kind: "adapter", module: "@acme/storage" } },
			],
			agentDir,
			io,
		);
		assert.equal(problems[0]?.fix, `Make ./adapters/custom.mjs loadable from ${agentDir}.`);
		assert.match(problems[0]!.why, /sessions recorded on other nodes/);
		assert.equal(problems[1]?.fix, "Install it with `atomic install npm:@acme/storage`.");
		assert.match(problems[1]!.why, /sessions recorded on other nodes/);
	});

	test("a failure other than a load error is not mistaken for a missing adapter", async () => {
		const io = new CountingIo();
		io.thrown = new TypeError("bug");
		await assert.rejects(
			storagePreconditionProblems([{ domain: "sessions", selection: shared() }], agentDir, io),
			TypeError,
		);
	});

	test("a satisfied selection passes without throwing", async () => {
		const io = new CountingIo();
		io.files.set("/abs/token", "token\n");
		await checkResumeStoragePreconditions(
			"switch-session",
			[{ domain: "sessions", selection: shared({ authToken: { file: "/abs/token" } }) }],
			agentDir,
			io,
		);
		assert.deepEqual(io.calls, [`load:${POSTGRES_ADAPTER_PACKAGE}`, "read:/abs/token"]);
	});
});

describe("tool path mapping for restored worktrees (#4329)", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "atomic-path-mapping-"));
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const mapping = (from: string, to: string) => ({
		from,
		to,
		snapshotId: "s".repeat(64),
		tree: "t".repeat(40),
		restoredAt: "2026-11-05T00:00:00.000Z",
	});

	test("an old-root absolute path resolves inside the restored worktree for the work that restored it", () => {
		withWorktreeRootMappings([mapping("/nodeA/repo", "/nodeB/wt")], () => {
			assert.equal(mapPathForCwd("/nodeA/repo/src/a.ts", "/nodeB/wt/src"), resolve("/nodeB/wt/src/a.ts"));
			assert.equal(mapPathForCwd("/nodeA/repo", "/nodeB/wt"), resolve("/nodeB/wt"));
		});
	});

	test("paths outside the old root or inside the new root are unchanged", () => {
		withWorktreeRootMappings([mapping("/nodeA/repo", "/nodeB/wt")], () => {
			assert.equal(mapPathForCwd("/nodeA/repository/x", "/nodeB/wt"), "/nodeA/repository/x");
			assert.equal(mapPathForCwd("/etc/hosts", "/nodeB/wt"), "/etc/hosts");
			assert.equal(mapPathForCwd("/nodeB/wt/x", "/nodeB/wt"), "/nodeB/wt/x");
		});
	});

	test("outside the work of a session or run that restored something, no path is mapped", () => {
		withWorktreeRootMappings([mapping("/nodeA/repo", "/nodeB/wt")], () => undefined);
		assert.equal(mapPathForCwd("/nodeA/repo/x", "/nodeB/wt"), "/nodeA/repo/x");
	});

	test("a restore is followed from any cwd, whether or not its old root exists here", () => {
		const here = join(root, "checkout-here");
		mkdirSync(here);
		withWorktreeRootMappings([mapping("/nodeA/repo", "/nodeB/wt"), mapping(here, join(root, "restored"))], () => {
			assert.equal(mapPathForCwd("/nodeA/repo/x", "/elsewhere"), resolve("/nodeB/wt/x"));
			assert.equal(mapPathForCwd(join(here, "x"), "/elsewhere"), join(root, "restored", "x"));
			assert.equal(mapPathForCwd("/nodeA/repository/x", "/elsewhere"), "/nodeA/repository/x");
		});
	});

	test("paths in a recorded checkout the cwd is in are never redirected; its sibling's restore still applies", () => {
		const repoA = join(root, "repo-a");
		const repoB = join(root, "repo-b");
		withWorktreeRootMappings([mapping(repoA, join(root, "wa")), mapping(repoB, join(root, "wb"))], () => {
			assert.equal(mapPathForCwd(join(repoA, "x"), join(repoA, "src")), join(repoA, "x"));
			assert.equal(mapPathForCwd(join(repoB, "x"), join(repoA, "src")), join(root, "wb", "x"));
		});
	});

	test("a chain of restores maps every earlier root to the newest worktree", () => {
		withWorktreeRootMappings([mapping("/nodeA/repo", "/nodeB/wt"), mapping("/nodeB/wt", "/nodeC/wt")], () => {
			assert.equal(mapPathForCwd("/nodeA/repo/a", "/nodeC/wt"), resolve("/nodeC/wt/a"));
			assert.equal(mapPathForCwd("/nodeB/wt/a", "/nodeC/wt"), resolve("/nodeC/wt/a"));
			assert.equal(mapPathForCwd("/nodeA/repo/a", "/nodeB/wt"), resolve("/nodeB/wt/a"));
		});
	});

	test("every root a session restored follows its own restore for work in any of them", () => {
		withWorktreeRootMappings(
			[mapping("/nodeA/repo", "/nodeB/repo"), mapping("/nodeA/feature", "/nodeB/feature")],
			() => {
				assert.equal(mapPathForCwd("/nodeA/feature/x", "/nodeB/repo"), resolve("/nodeB/feature/x"));
				assert.equal(mapPathForCwd("/nodeA/repo/x", "/nodeB/feature"), resolve("/nodeB/repo/x"));
			},
		);
	});

	test("two sessions' restores of the same root never mix, even while both are working (#4329)", async () => {
		const seen = async (to: string) =>
			withWorktreeRootMappings([mapping("/nodeA/repo-b", to)], async () => {
				await new Promise((settle) => setImmediate(settle));
				return mapPathForCwd("/nodeA/repo-b/README.md", "/nodeB/repo-a");
			});
		assert.deepEqual(await Promise.all([seen("/nodeB/wx"), seen("/nodeB/wy")]), [
			resolve("/nodeB/wx/README.md"),
			resolve("/nodeB/wy/README.md"),
		]);
	});

	test("work inside a run applies the run's restores first, then its own, and only while it runs", () => {
		const run = mapping("/old/run", "/w/run");
		const own = mapping("/w/run/stage", "/w/stage");
		withWorktreeRootMappings([run], () => {
			assert.equal(
				withWorktreeRootMappings([own], () => mapPathForCwd("/old/run/stage/x", "/elsewhere")),
				resolve("/w/stage/x"),
			);
			assert.equal(mapPathForCwd("/old/run/stage/x", "/elsewhere"), resolve("/w/run/stage/x"));
		});
	});

	test("a checkout that work restored itself follows its own restore, not the one of the session or run it runs in (#4329)", () => {
		const sessionRestores = [mapping("/old/repo-b", "/w/session-b"), mapping("/old/repo-c", "/w/session-c")];
		withWorktreeRootMappings(sessionRestores, () =>
			withWorktreeRootMappings([mapping("/old/repo-b", "/w/run-b")], () => {
				assert.equal(mapPathForCwd("/old/repo-b/state.txt", "/w/run-b"), resolve("/w/run-b/state.txt"));
				assert.equal(mapPathForCwd("/old/repo-c/state.txt", "/w/run-b"), resolve("/w/session-c/state.txt"));
			}),
		);
	});

	test("work given the scope it belongs to follows that scope instead of the one it was started in (#4329)", () => {
		const opened = mapping("/old/repo", "/w/run");
		withWorktreeRootMappings([mapping("/old/repo", "/w/other"), mapping("/old/other", "/w/x")], () =>
			withWorktreeRootMappings([], () => {
				assert.equal(mapPathForCwd("/old/repo/a", "/elsewhere"), resolve("/w/run/a"));
				assert.equal(mapPathForCwd("/old/other/a", "/elsewhere"), "/old/other/a");
			}, [opened]),
		);
	});

	test("the read and write tools resolve an old-root path into the restored worktree", async () => {
		const { resolveReadPath, resolveToCwd } = await import("../src/core/tools/path-utils.ts");
		const worktree = join(root, "wt");
		writeFileSync(join(root, "marker"), "");
		withWorktreeRootMappings([mapping("/nodeA/repo", worktree)], () => {
			assert.equal(resolveToCwd("/nodeA/repo/a.txt", worktree), join(worktree, "a.txt"));
			assert.equal(resolveToCwd("a.txt", worktree), join(worktree, "a.txt"));
			assert.equal(resolveReadPath("/nodeA/repo/a.txt", worktree), join(worktree, "a.txt"));
			assert.equal(resolveToCwd(join(dirname(worktree), "marker"), worktree), join(root, "marker"));
		});
	});

	test("a tool row's label leaves a path under a restore to its asynchronous resolution, which maps it", async () => {
		const { resolveToCwdAsync, resolveReadPathAsync, resolveToCwdIfUnambiguous } = await import(
			"../src/core/tools/path-utils.ts"
		);
		const worktree = join(root, "wt");
		assert.equal(resolveToCwdIfUnambiguous("a.txt", worktree), join(worktree, "a.txt"));
		await withWorktreeRootMappings([mapping("/nodeA/repo", worktree)], async () => {
			assert.equal(resolveToCwdIfUnambiguous("/nodeA/repo/a.txt", worktree), undefined);
			assert.equal(await resolveToCwdAsync("/nodeA/repo/a.txt", worktree), join(worktree, "a.txt"));
			assert.equal(await resolveReadPathAsync("/nodeA/repo/a.txt", worktree), join(worktree, "a.txt"));
		});
	});
});

describe("resume error family edge cases (#4329)", () => {
	test("a serialized error without a cause has no cause key, and a rebuilt one keeps Error's property shape", () => {
		const bare = new ResumePreconditionError({ entryPoint: "cli", problems: [PROBLEM] });
		assert.equal("cause" in serializeResumeError(bare), false);
		const form = {
			name: "ResumeFutureError",
			code: "future-code",
			message: "m",
			hint: "h",
			retryable: false,
			fields: {},
			cause: { name: "Error", message: "inner" },
		};
		const copy = rehydrateResumeError(form);
		for (const key of ["name", "message", "cause"] as const) {
			const descriptor = Object.getOwnPropertyDescriptor(copy, key);
			assert.deepEqual([descriptor?.enumerable, descriptor?.configurable], [false, true], key);
		}
	});

	test("the base class names itself and adds no cause unless given one", () => {
		const bare = new ResumeError("not-found", "Summary", "Do this.", { a: 1 });
		assert.equal(bare.name, "ResumeError");
		assert.equal("cause" in bare, false);
		assert.ok(Object.isFrozen(bare.fields));
		const cause = new Error("root");
		assert.equal(new ResumeError("not-found", "S", "H", {}, cause).cause, cause);
		assert.throws(
			() => new ResumePreconditionError({ entryPoint: "cli", problems: [] }),
			/ResumePreconditionError needs at least one problem/,
		);
	});

	test("guards reject other resume classes, functions, and mismatched name and code pairs", () => {
		const notFound = new ResumeNotFoundError({
			subject: "session",
			id: "r",
			reason: "shared-miss",
			storage: "postgres",
		});
		assert.equal(isResumePreconditionError(notFound), false);
		assert.equal(isResumeCatalogUnavailableError(notFound), false);
		assert.equal(isResumeNotFoundError({ name: "ResumePreconditionError", code: "not-found" }), false);
		assert.equal(isResumeError({ name: 7, code: "not-found" }), false);
		const named = Object.defineProperty(
			Object.assign(() => {}, { code: "not-found" }),
			"name",
			{
				value: "ResumeNotFoundError",
			},
		);
		assert.equal(isResumeError(named), false);
		assert.equal(isResumeNotFoundError(named), false);
	});

	test("findResumeError stops at a null cause", () => {
		assert.equal(findResumeError(new Error("x", { cause: null })), undefined);
		assert.equal(findResumeError("text"), undefined);
	});

	test("a rehydrated unknown resume error keeps the original's shape: enumerable code, hint, retryable and fields", () => {
		const form = { name: "ResumeFutureError", code: "future-code", message: "m", hint: "", retryable: false };
		const copy = rehydrateResumeError({ ...form, fields: { a: 1 }, cause: { name: "Error", message: "inner" } });
		assert.deepEqual(Object.keys(copy).sort(), ["code", "fields", "hint", "retryable"]);
		assert.equal(copy.name, "ResumeFutureError");
		assert.equal(copy.message, "m");
		assert.equal(copy.hint, "");
		assert.equal(copy.retryable, false);
		assert.deepEqual(copy.fields, { a: 1 });
		assert.ok(Object.isFrozen(copy.fields));
		assert.equal((copy.cause as Error).message, "inner");
		assert.equal("cause" in rehydrateResumeError({ ...form, fields: {} }), false);
	});
});

describe("tool path mapping edge cases (#4329)", () => {
	const mapping = (from: string, to: string) => ({
		from,
		to,
		snapshotId: "s".repeat(64),
		tree: "t".repeat(40),
		restoredAt: "2026-11-05T00:00:00.000Z",
	});

	test("a cwd in a directory of the old root whose name starts with two dots is in that root; its parent is not", () => {
		withWorktreeRootMappings([mapping("/old/repo", "/nodeB/wt")], () => {
			assert.equal(mapPathForCwd("/old/repo/x", "/old/repo/..cache"), "/old/repo/x");
			assert.equal(mapPathForCwd("/old/repo/x", "/old"), resolve("/nodeB/wt/x"));
		});
	});

	test("an unmapped path is returned exactly as given", () => {
		withWorktreeRootMappings([mapping("/nodeA/repo", "/nodeB/wt")], () => {
			assert.equal(mapPathForCwd("/etc//hosts", "/nodeB/wt"), "/etc//hosts");
		});
	});
});

describe("resume storage precondition messages (#4329)", () => {
	const agentDir = "/home/u/.atomic/agent";
	const adapter = (secrets: Extract<StorageSelection, { kind: "adapter" }>["secrets"]): StorageSelection => ({
		kind: "adapter",
		module: POSTGRES_ADAPTER_PACKAGE,
		secrets,
	});

	test("each problem says exactly what is missing and why", async () => {
		const io = new CountingIo();
		io.missingModules.add(POSTGRES_ADAPTER_PACKAGE);
		io.variables.set("EMPTY", "");
		io.files.set("/notdir/token", Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" }));
		io.files.set("/odd/token", new Error("no code"));
		const problems = await storagePreconditionProblems(
			[
				{
					domain: "sessions",
					selection: adapter({
						a: { env: "UNSET" },
						b: { env: "EMPTY" },
						c: { file: "/notdir/token" },
						d: { file: "/odd/token" },
					}),
				},
			],
			agentDir,
			io,
		);
		assert.deepEqual(problems, [
			{
				code: "adapter-not-installed",
				subject: `storage adapter ${POSTGRES_ADAPTER_PACKAGE}`,
				why: "this node's sessions storage selects it, and resuming reads sessions recorded on other nodes through it, but it cannot be loaded",
				fix: `Install it with \`atomic install npm:${POSTGRES_ADAPTER_PACKAGE}\`.`,
			},
			{
				code: "credential-missing",
				subject: "environment variable UNSET",
				why: `storage secret a of ${POSTGRES_ADAPTER_PACKAGE} reads it to authenticate to the shared storage, and it is not set`,
				fix: `Set UNSET for this process, or join with \`${STORAGE_JOIN_COMMAND}\` to keep the password in a file.`,
			},
			{
				code: "credential-missing",
				subject: "environment variable EMPTY",
				why: `storage secret b of ${POSTGRES_ADAPTER_PACKAGE} reads it to authenticate to the shared storage, and it is empty`,
				fix: `Set EMPTY for this process, or join with \`${STORAGE_JOIN_COMMAND}\` to keep the password in a file.`,
			},
			{
				code: "credential-missing",
				subject: "token file /notdir/token",
				why: `storage secret c of ${POSTGRES_ADAPTER_PACKAGE} reads it to authenticate to the shared storage, and it does not exist`,
				fix: `Write the password or token to /notdir/token (mode 600, readable by this user), or join again with \`${STORAGE_JOIN_COMMAND}\`.`,
			},
			{
				code: "credential-unreadable",
				subject: "token file /odd/token",
				why: `storage secret d of ${POSTGRES_ADAPTER_PACKAGE} reads it to authenticate to the shared storage, and it cannot be read (read failed)`,
				fix: `Write the password or token to /odd/token (mode 600, readable by this user), or join again with \`${STORAGE_JOIN_COMMAND}\`.`,
			},
		]);
	});

	test("an all-whitespace secret is missing whether it comes from the environment or a file", async () => {
		const io = new CountingIo();
		io.variables.set("BLANK", " \t ");
		io.files.set("/blank/token", "  \n");
		const problems = await storagePreconditionProblems(
			[{ domain: "sessions", selection: adapter({ a: { env: "BLANK" }, b: { file: "/blank/token" } }) }],
			agentDir,
			io,
		);
		assert.deepEqual(problems, [
			{
				code: "credential-missing",
				subject: "environment variable BLANK",
				why: `storage secret a of ${POSTGRES_ADAPTER_PACKAGE} reads it to authenticate to the shared storage, and it is empty`,
				fix: `Set BLANK for this process, or join with \`${STORAGE_JOIN_COMMAND}\` to keep the password in a file.`,
			},
			{
				code: "credential-missing",
				subject: "token file /blank/token",
				why: `storage secret b of ${POSTGRES_ADAPTER_PACKAGE} reads it to authenticate to the shared storage, and it is empty`,
				fix: `Write the password or token to /blank/token (mode 600, readable by this user), or join again with \`${STORAGE_JOIN_COMMAND}\`.`,
			},
		]);
	});

	test("the default I/O loads adapters without opening storage, reads files, reads the environment and probes Git", async () => {
		const { defaultResumePreflightIo } = await import("../src/core/resume/preflight.ts");
		const { setWorktreeSnapshotGit } = await import("../src/core/resume/git.ts");
		await assert.rejects(
			defaultResumePreflightIo.loadAdapter("@acme/atomic-storage-missing", agentDir, "sessions"),
			StorageAdapterLoadError,
		);
		const root = mkdtempSync(join(tmpdir(), "atomic-preflight-io-"));
		try {
			writeFileSync(join(root, "token"), "abc\n");
			assert.equal(await defaultResumePreflightIo.readText(join(root, "token")), "abc\n");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
		process.env.ATOMIC_TEST_RESUME_PREFLIGHT = "set";
		try {
			assert.equal(defaultResumePreflightIo.env("ATOMIC_TEST_RESUME_PREFLIGHT"), "set");
		} finally {
			delete process.env.ATOMIC_TEST_RESUME_PREFLIGHT;
		}
		assert.equal(await defaultResumePreflightIo.probeGit(), undefined);
		const previous = setWorktreeSnapshotGit(async () => ({ path: "/nonexistent/git-for-atomic-test", env: {} }));
		try {
			const missing = await defaultResumePreflightIo.probeGit();
			assert.ok(isGitUnavailableError(missing));
			assert.equal(missing.code, "not-installed");
		} finally {
			setWorktreeSnapshotGit(previous);
		}
		const provisionFailure = gitUnavailable();
		setWorktreeSnapshotGit(async () => {
			throw provisionFailure;
		});
		try {
			assert.equal(await defaultResumePreflightIo.probeGit(), provisionFailure);
			const timeout = new GitProvisionTimeoutError({ phase: "download", timeoutMs: 600_000, elapsedMs: 600_002 });
			setWorktreeSnapshotGit(async () => {
				throw timeout;
			});
			const timedOut = await defaultResumePreflightIo.probeGit();
			assert.ok(isGitUnavailableError(timedOut));
			assert.deepEqual(
				[timedOut.code, timedOut.platform, timedOut.cause],
				["not-installed", process.platform, timeout],
			);
			assert.equal(timedOut.fields.installDir, join(getBinDir(), "git"));
			setWorktreeSnapshotGit(async () => {
				throw provisionFailure;
			});
			const aborted = new AbortController();
			const reason = new Error("stopped");
			aborted.abort(reason);
			await assert.rejects(defaultResumePreflightIo.probeGit(aborted.signal), (error: unknown) => error === reason);
		} finally {
			setWorktreeSnapshotGit(previous);
		}
	});

	test("the git problem reuses Git's own install hint", async () => {
		const { gitUnavailableProblem } = await import("../src/core/resume/preflight.ts");
		const error = gitUnavailable();
		assert.deepEqual(gitUnavailableProblem(error, "a restore is needed"), {
			code: "git-unavailable",
			subject: "git (not-installed)",
			why: "a restore is needed",
			fix: error.hint,
		});
	});
});

describe("resume glue: remaining edge cases (#4329)", () => {
	const mapping = (from: string, to: string) => ({
		from,
		to,
		snapshotId: "s".repeat(64),
		tree: "t".repeat(40),
		restoredAt: "2026-11-05T00:00:00.000Z",
	});

	test("a guard does not accept a name that only stringifies to a resume class", () => {
		assert.equal(isResumeError({ name: { toString: () => "ResumeNotFoundError" }, code: "not-found" }), false);
	});

	test("a cwd in a sibling of the old root whose name extends it is outside that root", () => {
		withWorktreeRootMappings([mapping("/old/repo", "/nodeB/wt")], () => {
			assert.equal(mapPathForCwd("/old/repo/x", "/old/repository"), resolve("/nodeB/wt/x"));
		});
	});

	// Windows cannot run the shell script that stands in for a Git that starts and fails.
	test.skipIf(process.platform === "win32")(
		"the default I/O loads an installed adapter and reports a failing Git as a failure, not as missing",
		async () => {
			const { defaultResumePreflightIo } = await import("../src/core/resume/preflight.ts");
			const { setWorktreeSnapshotGit } = await import("../src/core/resume/git.ts");
			const adapter = join(
				dirname(new URL(import.meta.url).pathname),
				"..",
				"..",
				"storage-postgres",
				"postgres.js",
			);
			await defaultResumePreflightIo.loadAdapter(adapter, "/home/u/.atomic/agent", "sessions");
			// Not /bin/false: macOS has only /usr/bin/false, and a missing executable is rightly reported as not installed.
			const bin = mkdtempSync(join(tmpdir(), "resume-glue-failing-git-"));
			const failingGit = join(bin, "git");
			writeFileSync(failingGit, "#!/bin/sh\necho 'fatal: broken' >&2\nexit 1\n", { mode: 0o755 });
			const previous = setWorktreeSnapshotGit(async () => ({ path: failingGit, env: {} }));
			try {
				await assert.rejects(defaultResumePreflightIo.probeGit(), (error: unknown) => {
					const { name, exitCode, detail } = error as { name?: string; exitCode?: number; detail?: string };
					assert.deepEqual([name, exitCode, detail], ["WorkspaceGitError", 1, "fatal: broken"]);
					return true;
				});
			} finally {
				setWorktreeSnapshotGit(previous);
				rmSync(bin, { recursive: true, force: true });
			}
		},
	);

	test("tool paths keep stripping @ and normalizing unicode spaces", async () => {
		const { resolveToCwd } = await import("../src/core/tools/path-utils.ts");
		const base = mkdtempSync(join(tmpdir(), "resume-glue-tool-paths-"));
		try {
			writeFileSync(join(base, "a.ts"), "");
			writeFileSync(join(base, "a b.ts"), "");
			assert.equal(resolveToCwd("@a.ts", base), join(base, "a.ts"));
			assert.equal(resolveToCwd("a\u00A0b.ts", base), join(base, "a b.ts"));
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});

test("the catalog timeout error crosses process boundaries intact and is retryable (#4329)", async () => {
	const { ResumeCatalogTimeoutError, isResumeCatalogTimeoutError } = await import("../src/core/resume/errors.ts");
	const original = new ResumeCatalogTimeoutError({
		subject: "session",
		id: null,
		storage: "postgres",
		phase: "catalog-lookup",
		timeoutMs: 15000,
		elapsedMs: 15003,
	});
	assert.match(
		original.message,
		/^Cannot look up the session: the storage \(postgres\) did not answer within 15 seconds \(catalog-timeout\)\./,
	);
	const copy = rehydrateResumeError(JSON.parse(JSON.stringify(serializeResumeError(original))));
	assert.ok(copy instanceof ResumeCatalogTimeoutError);
	assert.deepEqual((copy as typeof original).fields, original.fields);
	assert.ok(isResumeCatalogTimeoutError({ name: "ResumeCatalogTimeoutError", code: "catalog-timeout" }));
	assert.equal(isResumeCatalogTimeoutError({ name: "ResumeCatalogTimeoutError", code: "catalog-unavailable" }), false);
	assert.ok(isRetryableResumeError(new Error("wrapped", { cause: copy })));
});
