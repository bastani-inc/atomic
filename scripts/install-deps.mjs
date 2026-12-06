// Installs this checkout's dependencies: the blueprint's install step.
//
// Usage: `node scripts/install-deps.mjs`
//
// In a checkout with its own install, or none yet, it runs `npm install --ignore-scripts`. A worktree whose
// `node_modules` links into another checkout's installed packages, as scripts/worktree-setup.mjs builds it (or as
// a link to that checkout's whole `node_modules`), must not run npm install: npm installs through those links, into
// the other checkout's packages. There it reruns `scripts/worktree-setup.mjs --no-build` instead, which links or
// installs for this worktree alone, and prints one line that says why.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MARKER } from "./worktree-setup.mjs";

const scripts = dirname(fileURLToPath(import.meta.url));

/** The checkout whose packages `directory` links to, when it is a link or a mirror scripts/worktree-setup.mjs made. */
function linkedSource(directory) {
	try {
		if (lstatSync(directory).isSymbolicLink()) return dirname(resolve(dirname(directory), readlinkSync(directory)));
	} catch {
		return undefined;
	}
	const marker = join(directory, MARKER);
	return existsSync(marker) ? readFileSync(marker, "utf8").trim() : undefined;
}

/**
 * The command that installs the dependencies of the checkout at `root`, with the reason when it isn't npm install.
 *
 * @param {string} root
 * @returns {{ command: string, args: string[], reason?: string }}
 */
export function installPlan(root) {
	const packages = join(root, "packages");
	const directories = [
		join(root, "node_modules"),
		...(existsSync(packages) ? readdirSync(packages).map((name) => join(packages, name, "node_modules")) : []),
	];
	for (const directory of directories) {
		const source = linkedSource(directory);
		if (source === undefined) continue;
		return {
			command: process.execPath,
			args: [join(scripts, "worktree-setup.mjs"), "--no-build"],
			reason: `node_modules links into the installed packages of ${source}, and npm install there would change that checkout's packages, so this runs scripts/worktree-setup.mjs --no-build instead.`,
		};
	}
	return { command: "npm", args: ["install", "--ignore-scripts"] };
}

// Node runs a script by its real path, so a run through a linked directory still compares equal.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const root = dirname(scripts);
	const plan = installPlan(root);
	if (plan.reason) console.log(`[install-deps] ${plan.reason}`);
	const result = spawnSync(plan.command, plan.args, {
		cwd: root,
		stdio: "inherit",
		shell: process.platform === "win32" && plan.command === "npm",
	});
	process.exit(result.status ?? 1);
}
