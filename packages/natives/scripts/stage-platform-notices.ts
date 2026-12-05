/**
 * Copies `LICENSE` and `NOTICE` (`LicenseRef-blockdiff`) into every generated
 * `packages/natives/npm/<target>/` platform package directory and lists both in each
 * platform `package.json`'s `files` array so every published `@bastani/atomic-natives-*`
 * package ships the provenance notice beside its compiled `.node` binary.
 */

import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(scriptDir, "..");
const npmDir = join(packageRoot, "npm");
const noticeSrc = join(packageRoot, "NOTICE");
const licenseSrc = join(packageRoot, "LICENSE");

if (!existsSync(noticeSrc)) {
	throw new Error(`Missing required notice file: ${noticeSrc}`);
}
if (!existsSync(npmDir)) {
	throw new Error(`Missing generated npm platform directory: ${npmDir}`);
}

let staged = 0;
for (const entry of readdirSync(npmDir, { withFileTypes: true })) {
	if (!entry.isDirectory()) continue;
	const targetDir = join(npmDir, entry.name);
	const manifestPath = join(targetDir, "package.json");
	if (!existsSync(manifestPath)) continue;

	copyFileSync(noticeSrc, join(targetDir, "NOTICE"));
	if (existsSync(licenseSrc)) {
		copyFileSync(licenseSrc, join(targetDir, "LICENSE"));
	}

	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
		files?: string[];
		[key: string]: unknown;
	};
	const files = Array.isArray(manifest.files) ? [...manifest.files] : [];
	if (!files.includes("NOTICE")) files.push("NOTICE");
	if (existsSync(licenseSrc) && !files.includes("LICENSE")) files.push("LICENSE");
	manifest.files = files;
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	staged += 1;
}

if (staged === 0) {
	throw new Error(`No platform packages found in ${npmDir}`);
}
