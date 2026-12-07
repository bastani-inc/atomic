import assert from "node:assert/strict";
import { join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

/**
 * A broker hands on the lock it took to start once it listens, with the directory work done off its thread. The lock's
 * directory can be replaced meanwhile (the agent directory deleted and made again by the next broker): the hand-on then
 * touches nothing in the replacement, as the synchronous release's check leaves it untouched.
 */

const race = vi.hoisted(() => ({
	afterStaging: undefined as (() => void) | undefined,
	afterPublish: undefined as (() => void) | undefined,
}));

// Runs the test's hook once the hand-on has written its staged generation, the last step before it publishes.
vi.mock("fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs/promises")>();
	const writeFile = (async (...args: Parameters<typeof actual.writeFile>) => {
		await actual.writeFile(...args);
		const hook = race.afterStaging;
		if (hook !== undefined && /\.staging-[^/\\]+[/\\]owner$/.test(String(args[0]))) {
			race.afterStaging = undefined;
			hook();
		}
	}) as typeof actual.writeFile;
	// And once an asynchronous rename has published a generation, the step before the old one is retired.
	const rename = (async (...args: Parameters<typeof actual.rename>) => {
		await actual.rename(...args);
		const hook = race.afterPublish;
		if (hook !== undefined && /\.gen\d+$/.test(String(args[1]))) {
			race.afterPublish = undefined;
			hook();
		}
	}) as typeof actual.rename;
	return { ...actual, default: { ...actual, writeFile, rename }, writeFile, rename };
});

const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
const { acquireSocketReplacementLock } = await import("../../packages/intercom/broker/socket-replacement-lock.js");

const root = makeTempDirectory("ic-lock-async-release-");
afterAll(() => removeTempDirectory(root));
afterEach(() => {
	race.afterStaging = undefined;
	race.afterPublish = undefined;
});

test("the lock handed on off the thread leaves a lock directory that replaced its own as it found it", async () => {
	const directory = join(root, "intercom");
	fs.mkdirSync(directory);
	const lockPath = join(directory, "broker.sock.replace.lock");
	const lock = await acquireSocketReplacementLock(lockPath);
	const generation = fs.readdirSync(directory).find((name) => /\.gen\d+$/.test(name));
	assert.ok(generation !== undefined, "the broker holds a generation");
	let replaced = false;
	race.afterStaging = () => {
		// The next broker's directory, with a generation of the same number, takes the lock directory's place.
		fs.renameSync(directory, join(root, "intercom-removed"));
		fs.mkdirSync(directory);
		fs.mkdirSync(join(directory, generation));
		fs.writeFileSync(join(directory, generation, "owner"), "another broker's record\n");
		replaced = true;
	};

	await lock.releaseAsync();

	assert.equal(replaced, true, "the directory was replaced while the hand-on ran");
	assert.deepEqual(fs.readdirSync(directory), [generation], "nothing published, retired or left in the replacement");
	assert.equal(fs.readFileSync(join(directory, generation, "owner"), "utf8"), "another broker's record\n");
});

test("no wait falls between publishing the released generation and retiring the held one, so a replacement's generation is never retired", async () => {
	const directory = join(root, "intercom-publish");
	fs.mkdirSync(directory);
	const lockPath = join(directory, "broker.sock.replace.lock");
	const lock = await acquireSocketReplacementLock(lockPath);
	const generation = fs.readdirSync(directory).find((name) => /\.gen\d+$/.test(name));
	assert.ok(generation !== undefined);
	race.afterPublish = () => {
		fs.renameSync(directory, join(root, "intercom-publish-removed"));
		fs.mkdirSync(directory);
		fs.mkdirSync(join(directory, generation));
		fs.writeFileSync(join(directory, generation, "owner"), "another broker's record\n");
	};

	await lock.releaseAsync();

	if (fs.readdirSync(root).includes("intercom-publish-removed"))
		assert.equal(
			fs.readFileSync(join(directory, generation, "owner"), "utf8"),
			"another broker's record\n",
			"the replacement's generation of the same number is still there",
		);
});

test("the lock handed on off the thread is taken by the next broker, and leaves no staged or retired generation", async () => {
	const directory = join(root, "intercom-next");
	fs.mkdirSync(directory);
	const lockPath = join(directory, "broker.sock.replace.lock");
	const first = await acquireSocketReplacementLock(lockPath);
	await first.releaseAsync();
	assert.equal(first.held(), false);
	const next = await acquireSocketReplacementLock(lockPath);
	assert.equal(next.held(), true, "the next broker takes the lock");
	next();
	assert.ok(
		fs.readdirSync(directory).every((name) => !name.includes(".staging-") && !name.includes(".trash-")),
		"no staged or retired generation is left",
	);
});
