import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as atomicSdk from "@bastani/atomic";
import { mountLinuxLoopVerified } from "@bastani/atomic-natives";
import { afterEach, describe, test } from "vitest";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-native-loop-")));
	tempDirs.push(dir);
	return dir;
}

describe("native Linux verified loop mount binding", () => {
	test("is an internal natives helper and is not re-exported from @bastani/atomic", () => {
		assert.equal(typeof mountLinuxLoopVerified, "function");
		assert.equal("mountLinuxLoopVerified" in atomicSdk, false);
	});

	test.runIf(process.platform !== "linux")("returns ENOSYS and fallbackEligible off Linux", async () => {
		const outcome = await mountLinuxLoopVerified({
			imagePath: "/tmp/worktree.img",
			mountPoint: "/tmp/wt",
			expectedDevice: "1",
			expectedInode: "1",
		});
		assert.equal(outcome.mounted, false);
		assert.equal(outcome.code, "ENOSYS");
		assert.equal(outcome.stage, "unsupported");
		assert.equal(outcome.fallbackEligible, true);
	});

	test.runIf(process.platform === "linux")(
		"validates arguments and refuses mismatched identity, symlinks, and non-directory targets before loop ioctls",
		async () => {
			await assert.rejects(
				mountLinuxLoopVerified({
					imagePath: "",
					mountPoint: "/tmp/wt",
					expectedDevice: "1",
					expectedInode: "1",
				}),
				/imagePath/u,
			);
			await assert.rejects(
				mountLinuxLoopVerified({
					imagePath: "/tmp/a\0b",
					mountPoint: "/tmp/wt",
					expectedDevice: "1",
					expectedInode: "1",
				}),
				/NUL/u,
			);
			await assert.rejects(
				mountLinuxLoopVerified({
					imagePath: "/tmp/worktree.img",
					mountPoint: "/tmp/wt",
					expectedDevice: "0",
					expectedInode: "1",
				}),
				/non-zero/u,
			);
			await assert.rejects(
				mountLinuxLoopVerified({
					imagePath: "/tmp/worktree.img",
					mountPoint: "/tmp/wt",
					expectedDevice: "not-a-number",
					expectedInode: "1",
				}),
				/expectedDevice/u,
			);

			const dir = makeTempDir();
			const img = join(dir, "worktree.img");
			const mnt = join(dir, "wt");
			writeFileSync(img, "placeholder");
			mkdirSync(mnt);
			const st = statSync(img, { bigint: true });

			const stale = await mountLinuxLoopVerified({
				imagePath: img,
				mountPoint: mnt,
				expectedDevice: st.dev.toString(),
				expectedInode: (st.ino + 1n).toString(),
			});
			assert.equal(stale.mounted, false);
			assert.equal(stale.stage, "open_image");
			assert.equal(stale.code, "ESTALE");
			assert.equal(stale.fallbackEligible, false);

			const imgLink = join(dir, "link.img");
			symlinkSync(img, imgLink);
			const symImg = await mountLinuxLoopVerified({
				imagePath: imgLink,
				mountPoint: mnt,
				expectedDevice: st.dev.toString(),
				expectedInode: st.ino.toString(),
			});
			assert.equal(symImg.mounted, false);
			assert.equal(symImg.stage, "open_image");
			assert.equal(symImg.code, "ELOOP");
			assert.equal(symImg.fallbackEligible, false);

			const mntLink = join(dir, "wt-link");
			symlinkSync(mnt, mntLink);
			for (const candidate of [mntLink, `${mntLink}/`]) {
				const symMnt = await mountLinuxLoopVerified({
					imagePath: img,
					mountPoint: candidate,
					expectedDevice: st.dev.toString(),
					expectedInode: st.ino.toString(),
				});
				assert.equal(symMnt.mounted, false);
				assert.equal(symMnt.stage, "open_mount_point");
				assert.ok(symMnt.code === "ELOOP" || symMnt.code === "ENOTDIR", `${candidate}: ${symMnt.code}`);
				assert.equal(symMnt.fallbackEligible, false);
			}

			const fileMnt = await mountLinuxLoopVerified({
				imagePath: img,
				mountPoint: img,
				expectedDevice: st.dev.toString(),
				expectedInode: st.ino.toString(),
			});
			assert.equal(fileMnt.mounted, false);
			assert.equal(fileMnt.stage, "open_mount_point");
			assert.equal(fileMnt.code, "ENOTDIR");
			assert.equal(fileMnt.fallbackEligible, false);
		},
	);
});
