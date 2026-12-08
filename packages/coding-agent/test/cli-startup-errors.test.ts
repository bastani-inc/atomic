import { beforeAll, expect, it, vi } from "vitest";
import {
	exitOnDecisionConfigError,
	exitOnStartupFailure,
	loadStartupFailureRedaction,
	type StartupFailureIo,
} from "../src/cli/settings-startup.ts";
import { SessionAlreadyOpenError } from "../src/core/session-manager-errors.ts";
import { StorageConfigError, StorageUnavailableError } from "../src/core/storage/errors.ts";
import { SessionConflictError } from "../src/core/storage/session/errors.ts";
import { rpcTransportError } from "../src/modes/rpc/rpc-transport-error.ts";

// As in a session, which loads the redaction of startup reports as it starts.
beforeAll(() => loadStartupFailureRedaction());

it("reports an engine startup failure with its named extension diagnostic, without rethrowing the transport stack", () => {
	const printed: string[] = [];
	const exits: number[] = [];
	const exit = new Error("exit sentinel");
	const failure = rpcTransportError(
		"Agent process exited (code=1 signal=null). Stderr: Error: Failed to load extension \"legacy.ts\": Cannot find module 'missing-dependency'",
	);
	expect(() =>
		exitOnDecisionConfigError(failure, {
			error: (text) => printed.push(text),
			exit: (code) => {
				exits.push(code);
				throw exit;
			},
		}),
	).toThrow(exit);
	expect(exits).toEqual([1]);
	expect(printed).toHaveLength(1);
	expect(printed[0]).toContain(failure.message);
	expect(printed[0]).not.toContain("at rpcTransportError");
});

it("ends a run refused for a session another live process holds with exit code 75 and its message (#5135)", () => {
	const printed: string[] = [];
	const exits: number[] = [];
	const exit = new Error("exit sentinel");
	const failure = new SessionAlreadyOpenError("s-1", { pid: 42, host: "node-a" });
	expect(() =>
		exitOnDecisionConfigError(failure, {
			error: (text) => printed.push(text),
			exit: (code) => {
				exits.push(code);
				throw exit;
			},
		}),
	).toThrow(exit);
	expect(exits).toEqual([75]);
	expect(printed).toEqual([expect.stringContaining("Error: Session s-1 is already open in process 42 on node-a.")]);
});

it("ends a run whose session another process wrote to meanwhile with exit code 1 and a message naming it (#5135)", () => {
	const printed: string[] = [];
	const exits: number[] = [];
	const exit = new Error("exit sentinel");
	expect(() =>
		exitOnDecisionConfigError(new SessionConflictError("s-2", 1, 4), {
			error: (text) => printed.push(text),
			exit: (code) => {
				exits.push(code);
				throw exit;
			},
		}),
	).toThrow(exit);
	expect(exits).toEqual([1]);
	expect(printed).toEqual([
		expect.stringContaining(
			"Error: Another process wrote to session s-2 while this one was writing to it (expected 1 entries, found 4), so this run stopped. Resume the session again",
		),
	]);
});

class Exited extends Error {
	constructor(readonly code: number) {
		super(`exited with ${code}`);
	}
}

/** What `exitOnStartupFailure` prints for `error`, and the status it exits with. */
async function startupFailure(error: unknown): Promise<{ printed: string[]; code: number }> {
	const printed: string[] = [];
	const io: StartupFailureIo = {
		error: (text) => printed.push(text),
		exit: (code) => {
			throw new Exited(code);
		},
	};
	const exited = await exitOnStartupFailure(error, io).then(
		() => undefined,
		(caught: unknown) => caught,
	);
	expect(exited).toBeInstanceOf(Exited);
	return { printed, code: (exited as Exited).code };
}

const MIGRATE_HINT =
	'Role "atomic_runtime" lacks a privilege PostgreSQL requires: must be owner of table atomic_open (SQLSTATE 42501). Changing Atomic\'s tables needs their owner: the schema is behind this version of Atomic. Run `atomic storage migrate` as the owner role (the role that owns schema atomic), then start again.';

it("ends startup with a storage configuration error a store's open reported inside a storage error, without a stack (#8016)", async () => {
	const config = new StorageConfigError("sdk", "privileges", "missing-privilege", MIGRATE_HINT);
	const wrapped = new StorageUnavailableError({ adapter: "postgres", location: "db.example.com/atomic" }, config);

	const { printed, code } = await startupFailure(wrapped);

	expect(code).toBe(1);
	expect(printed).toEqual([
		expect.stringContaining(
			'Error: Invalid storage configuration: privileges (missing-privilege). Role "atomic_runtime" lacks a privilege',
		),
	]);
	expect(printed[0]).toContain("Run `atomic storage migrate` as the owner role");
	expect(printed[0]).not.toMatch(/\n\s+at /);
});

it("prints a startup failure Atomic does not know, with its stack and what caused it, and exits 1 instead of rejecting (#8016)", async () => {
	const failure = new TypeError("cannot read the session header", { cause: new RangeError("offset out of range") });

	const { printed, code } = await startupFailure(failure);

	expect(code).toBe(1);
	expect(printed).toHaveLength(1);
	const [text] = printed;
	expect(text).toContain("TypeError: cannot read the session header");
	expect(text).toMatch(/\n\s+at /);
	expect(text).toContain("Caused by: RangeError: offset out of range");
});

it("prints a thrown value that is not an error, and exits 1 (#8016)", async () => {
	const { printed, code } = await startupFailure("the engine closed its pipe");

	expect(code).toBe(1);
	expect(printed).toEqual([expect.stringContaining("Error: the engine closed its pipe")]);
});

/** A token-shaped fixture, built at run time so no token-shaped literal is in the source. */
const CAUSE_TOKEN = ["ghp", "0123456789abcdefghijCAUSETOKEN"].join("_");

/** A failure whose message, wrapped error and stack each hold a password or a token, none of them in a URL. */
function failureWithCredentials(): Error {
	const failure = new Error("THE FAILURE password=MESSAGE-PASSWORD", {
		cause: new Error(`the pool closed: token: ${CAUSE_TOKEN}`),
	});
	failure.stack = "Error: THE FAILURE password=MESSAGE-PASSWORD\n    at connect (dbPassword=STACK-PASSWORD)";
	return failure;
}

it("prints an unknown startup failure with every credential redacted, in its message, the errors it wraps and its stack (#8016)", async () => {
	const { printed, code } = await startupFailure(failureWithCredentials());

	expect(code).toBe(1);
	const [text = ""] = printed;
	expect(text).toContain("Error: THE FAILURE password=");
	expect(text).toContain("Caused by: Error: the pool closed: token: ");
	expect(text).not.toMatch(/MESSAGE-PASSWORD|CAUSETOKEN|STACK-PASSWORD/);
});

it("prints only fixed words, and the advice of Atomic's own reason, when the full redaction cannot load (#8016)", async () => {
	vi.resetModules();
	vi.doMock("../src/utils/credential-redaction.ts", () => {
		throw new Error("the redaction module could not load");
	});
	try {
		const { exitOnUnhandledStartupFailure } = await import("../src/cli/settings-startup.ts");
		const report = async (error: unknown) => {
			const printed: string[] = [];
			const exited = await exitOnUnhandledStartupFailure(error, {
				error: (text) => printed.push(text),
				exit: (code) => {
					throw new Exited(code);
				},
			}).catch((caught: unknown) => caught);
			expect(exited).toBeInstanceOf(Exited);
			expect((exited as Exited).code).toBe(1);
			expect(printed).toHaveLength(1);
			return printed[0] ?? "";
		};
		const withheld =
			"Its details are not shown: they could not be checked for credentials. Start Atomic again to see them; if it fails the same way, install it again.";

		// Credentials in shapes a partial redaction misses: a scheme in an authorization field's value.
		const unknown = failureWithCredentials();
		unknown.message = `THE FAILURE Authorization: ${["Bearer", "opaque0123456789SECRET"].join(" ")} token=${["Basic", "dXNlcjpwYXNzSECRET"].join(" ")}`;
		expect(await report(unknown)).toBe(`Error: Atomic failed to start.\n${withheld}`);

		const config = new StorageUnavailableError(
			{ adapter: "postgres", location: "db.example.com/atomic" },
			new StorageConfigError("sdk", "privileges", "missing-privilege", "permission denied (opaque0123456789SECRET)"),
		);
		const text = await report(config);
		expect(text).toBe(
			`Error: Atomic failed to start.\nThe database role lacks a privilege it needs: grant it, or run \`atomic storage migrate\` as the owner role (see "Set up the database" in docs/storage/postgres.md).\n${withheld}`,
		);
		expect(text).not.toMatch(/SECRET|THE FAILURE|permission denied/);
	} finally {
		vi.doUnmock("../src/utils/credential-redaction.ts");
		vi.resetModules();
	}
});
