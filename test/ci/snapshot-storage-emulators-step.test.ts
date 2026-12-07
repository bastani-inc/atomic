import assert from "node:assert/strict";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { parse } from "yaml";
import {
	makeTempDirectory,
	readStreamText,
	readTextSync,
	removeTempDirectory,
	spawnProcess,
} from "../helpers/runtime.js";
import { readText } from "./workflow-text.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
/** The host ports the step publishes Azurite, MinIO and fake-gcs-server on, in that order. */
const EMULATOR_PORTS = ["19100", "19200", "19300"] as const;

/**
 * What one connection gets. "close" ends it without an answer, as Docker's proxy does while the server in the
 * container isn't listening yet. "cut-short" sends a 403 head that promises a body and then closes.
 */
type Answer = "close" | "cut-short" | number;

interface FakeEmulator {
	readonly port: number;
	/** Connections made to it, one per probe. */
	connections(): number;
	close(): Promise<void>;
}

/** A local server that gives its Nth connection `answers[N]`, and the last answer after that. */
async function fakeEmulator(answers: readonly Answer[]): Promise<FakeEmulator> {
	let connections = 0;
	const server = createServer((socket) => {
		const answer = answers[Math.min(connections, answers.length - 1)];
		connections += 1;
		socket.on("error", () => {});
		if (answer === "close") {
			socket.destroy();
			return;
		}
		let head = "";
		socket.on("data", (chunk: Buffer) => {
			head += chunk.toString("latin1");
			if (!head.includes("\r\n\r\n")) return;
			socket.end(
				answer === "cut-short"
					? "HTTP/1.1 403 Forbidden\r\nContent-Length: 7\r\nConnection: close\r\n\r\n"
					: `HTTP/1.1 ${answer} Status\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`,
			);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address !== null && typeof address === "object");
	return {
		port: address.port,
		connections: () => connections,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

async function emulatorStepScript(): Promise<string> {
	const workflow = parse(await readText(join(root, ".github/workflows/test.yml"))) as {
		jobs: Record<string, { steps: { name?: string; run?: string }[] }>;
	};
	const step = workflow.jobs["storage-conformance"]?.steps.find((candidate) =>
		candidate.name?.startsWith("Start snapshot storage emulators"),
	);
	assert.ok(step?.run, "the storage-conformance job starts the snapshot storage emulators");
	return step.run;
}

/**
 * Runs the workflow's own step with `docker`, `openssl` and `sleep` replaced by shell functions, against local
 * servers in place of the published emulator ports. `curl` and bash are real.
 */
async function runEmulatorStep(
	emulators: readonly FakeEmulator[],
	sleepBody: string,
): Promise<{ readonly exitCode: number; readonly stderr: string; readonly dockerCalls: string[] }> {
	let script = await emulatorStepScript();
	EMULATOR_PORTS.forEach((published, index) => {
		assert.ok(script.includes(published), `the step publishes an emulator on ${published}`);
		script = script.replaceAll(published, String(emulators[index]!.port));
	});
	const dir = makeTempDirectory("atomic-emulator-step-");
	try {
		const dockerCalls = join(dir, "docker-calls");
		const stubs = [
			`docker() { printf '%s\\n' "$*" >> "$ATOMIC_TEST_DOCKER_CALLS"; }`,
			"openssl() { printf 'stub-key'; }",
			`sleep() { ${sleepBody}; }`,
		].join("\n");
		const child = spawnProcess(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", `${stubs}\n${script}`], {
			env: { ...process.env, ATOMIC_TEST_DOCKER_CALLS: dockerCalls },
			stdout: "ignore",
			stderr: "pipe",
		});
		const [exitCode, stderr] = await Promise.all([child.exited, readStreamText(child.stderr)]);
		const calls = readTextSync(dockerCalls, { encoding: "utf8", flag: "a+" }).trimEnd().split("\n");
		return { exitCode, stderr, dockerCalls: calls };
	} finally {
		removeTempDirectory(dir);
	}
}

test("the snapshot storage emulator step waits for each emulator's complete HTTP answer below 500, not an open port", async () => {
	const emulators = [
		await fakeEmulator(["close", "close", "close", 400]),
		await fakeEmulator([503, 503, 403]),
		await fakeEmulator(["cut-short", 404]),
	];
	try {
		const result = await runEmulatorStep(emulators, ":");

		assert.equal(result.exitCode, 0, result.stderr);
		assert.deepEqual(
			emulators.map((emulator) => emulator.connections()),
			[4, 3, 2],
			"each emulator is probed until it gives a complete answer below 500",
		);
	} finally {
		await Promise.all(emulators.map((emulator) => emulator.close()));
	}
});

test("the snapshot storage emulator step starts no probe after its deadline and fails with each emulator's logs", async () => {
	const emulators = [await fakeEmulator([503, 400]), await fakeEmulator([403]), await fakeEmulator([404])];
	try {
		// The first wait between probes carries the step past its deadline; the answer after it would be ready.
		const result = await runEmulatorStep(emulators, "SECONDS=$((deadline + 1))");

		assert.equal(result.exitCode, 1, result.stderr);
		assert.equal(emulators[0]!.connections(), 1, "no probe starts after the deadline");
		assert.match(
			result.stderr,
			new RegExp(`::error::The emulator on port ${emulators[0]!.port} was not ready within 90 seconds`, "u"),
		);
		for (const name of ["atomic-ci-azurite", "atomic-ci-minio", "atomic-ci-gcs"]) {
			assert.ok(result.dockerCalls.includes(`logs --tail 50 ${name}`), `prints the logs of ${name}`);
		}
	} finally {
		await Promise.all(emulators.map((emulator) => emulator.close()));
	}
});
