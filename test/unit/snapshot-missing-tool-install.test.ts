import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import { missingToolsError } from "../../packages/coding-agent/src/core/snapshots/host-tools.ts";
import type { OsRelease } from "../../packages/coding-agent/src/utils/git-install-command.ts";

/** The distribution the machine's os-release file names, as the tests set it. */
const machine = vi.hoisted(() => ({ osRelease: undefined as OsRelease | undefined }));

vi.mock("../../packages/coding-agent/src/utils/git-install-command.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../packages/coding-agent/src/utils/git-install-command.ts")>()),
	readOsReleaseAsync: async () => machine.osRelease,
}));

const UBUNTU: OsRelease = { id: "ubuntu", idLike: ["debian"] };
const GENTOO: OsRelease = { id: "gentoo", idLike: [] };
const NEEDS_TWO =
	"Atomic needs `mkfs.xfs` (from the xfsprogs package) to make worktree disk images and `git` (from the git package) to check out the repository into a base image, and they aren't installed or on PATH. ";

afterEach(() => {
	machine.osRelease = undefined;
	vi.restoreAllMocks();
});

describe.skipIf(process.platform !== "linux")("how a Linux machine is told to install what snapshots need", () => {
	it("gives the distribution's command, with sudo unless Atomic runs as root", async () => {
		machine.osRelease = UBUNTU;
		vi.spyOn(process, "getuid").mockReturnValue(1000);
		assert.equal(
			(await missingToolsError(["mkfs.xfs", "git"])).message,
			`${NEEDS_TWO}Install them with \`sudo apt-get update && sudo apt-get install -y xfsprogs git\`, then run the command again.`,
		);
		vi.spyOn(process, "getuid").mockReturnValue(0);
		assert.equal(
			(await missingToolsError(["mkfs.xfs"])).message,
			"Atomic needs `mkfs.xfs` (from the xfsprogs package) to make worktree disk images, and it isn't installed or on PATH. Install it with `apt-get update && apt-get install -y xfsprogs`, then run the command again.",
		);
	});

	it("names the packages to install on a distribution it has no command for", async () => {
		machine.osRelease = GENTOO;
		assert.equal(
			(await missingToolsError(["mkfs.xfs"])).message,
			"Atomic needs `mkfs.xfs` (from the xfsprogs package) to make worktree disk images, and it isn't installed or on PATH. Install the xfsprogs package with your distribution's package manager, then run the command again.",
		);
		assert.equal(
			(await missingToolsError(["mkfs.xfs", "git", "fsfreeze"])).message,
			"Atomic needs `mkfs.xfs` (from the xfsprogs package) to make worktree disk images, `git` (from the git package) to check out the repository into a base image, and `fsfreeze` (from the util-linux package) to pause a worktree while it is saved, and they aren't installed or on PATH. Install the xfsprogs, git, and util-linux packages with your distribution's package manager, then run the command again.",
		);
	});
});

describe.skipIf(process.platform === "linux")(
	"how a machine other than Linux is told to install what snapshots need",
	() => {
		it("never gives a Linux command, even where an os-release file names a distribution", async () => {
			machine.osRelease = UBUNTU;
			assert.equal(
				(await missingToolsError(["mkfs.xfs", "git"])).message,
				`${NEEDS_TWO}Install them, or add the folder that holds them to PATH, then run the command again.`,
			);
		});
	},
);
