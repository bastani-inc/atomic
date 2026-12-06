// Checks which install scripts/install-deps.mjs chooses for a checkout's node_modules layout.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { installPlan } from "./install-deps.mjs";
import { linkInstalledPackages } from "./worktree-setup.mjs";

const worktreeSetup = join(dirname(fileURLToPath(import.meta.url)), "worktree-setup.mjs");

// worktree-setup.mjs gives Windows worktrees their own install instead of links.
const links = { skip: process.platform === "win32" && "worktree links are not used on Windows" };

function write(path, text = "") {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

/** A main checkout with an installed package, and a worktree of the same repository with no install yet. */
function checkouts(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "install-deps-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const source = join(root, "main");
	const target = join(root, "worktrees", "feature");
	for (const checkout of [source, target]) write(join(checkout, "packages", "ai", "package.json"), "{}");
	write(join(source, "node_modules", "@types", "node", "index.d.ts"));
	return { source, target };
}

test(
	"a worktree whose node_modules worktree-setup.mjs linked to another checkout reruns worktree-setup.mjs",
	links,
	(t) => {
		const { source, target } = checkouts(t);
		linkInstalledPackages({ source, target });
		const plan = installPlan(target);
		assert.deepEqual(
			{ command: plan.command, args: plan.args },
			{
				command: process.execPath,
				args: [worktreeSetup, "--no-build"],
			},
		);
		assert.equal(
			plan.reason,
			`node_modules links into the installed packages of ${source}, and npm install there would change that checkout's packages, so this runs scripts/worktree-setup.mjs --no-build instead.`,
		);
	},
);

test("a worktree whose node_modules is a link to another checkout's reruns worktree-setup.mjs", links, (t) => {
	const { source, target } = checkouts(t);
	symlinkSync(join(source, "node_modules"), join(target, "node_modules"));
	const plan = installPlan(target);
	assert.deepEqual(plan.args, [worktreeSetup, "--no-build"]);
	assert.match(plan.reason ?? "", new RegExp(`^node_modules links into the installed packages of ${source}, `));
});

test("a checkout with its own install, or none yet, runs npm install --ignore-scripts", (t) => {
	const { source, target } = checkouts(t);
	for (const checkout of [source, target]) {
		assert.deepEqual(installPlan(checkout), { command: "npm", args: ["install", "--ignore-scripts"] });
	}
});
