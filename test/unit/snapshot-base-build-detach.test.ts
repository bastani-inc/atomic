import assert from "node:assert/strict";
import { afterEach, describe, test } from "vitest";
import { isSnapshotError, SnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

const busy = (): SnapshotError =>
	new SnapshotError({ code: "busy", message: "Programs are using the folder.", retryable: true });

/** A stand-in controller whose detaches fail with each of `failures` in turn, then detach. */
function controllerFailingDetach(failures: readonly Error[]) {
	const mock = createMockMount();
	const left = [...failures];
	let detaches = 0;
	const unmount = mock.controller.unmount.bind(mock.controller);
	mock.controller.unmount = async (context) => {
		detaches += 1;
		const failure = left.shift();
		if (failure) throw failure;
		await unmount(context);
	};
	return { mock, detaches: () => detaches };
}

describe("a base build detaches the image it built", () => {
	test("once the new volume is let go, when something held it for a moment", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-detach-");
		const { mock, detaches } = controllerFailingDetach([busy(), busy()]);

		const prepared = await prepareTestBase(sandbox, mock.controller);

		assert.match(prepared.base.baseId, /^base-/u);
		assert.equal(detaches(), 3);
		assert.equal(mock.mounted.size, 0, "the image is detached");
	});

	test("and does not try again after a failure that is not a busy volume", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-detach-io-");
		const io = new SnapshotError({ code: "io", message: "Failed to dismount VHDX.", retryable: false });
		const { mock, detaches } = controllerFailingDetach([io]);

		await assert.rejects(prepareTestBase(sandbox, mock.controller), (error) => error === io);
		assert.equal(detaches(), 1);
	});

	test("and reports the volume busy when it stays held", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-detach-held-");
		const { mock, detaches } = controllerFailingDetach(Array.from({ length: 50 }, busy));

		await assert.rejects(
			prepareTestBase(sandbox, mock.controller),
			(error) => isSnapshotError(error) && error.code === "busy",
		);
		assert.ok(detaches() > 1 && detaches() < 50, `${detaches()} detaches`);
	}, 30_000);
});
