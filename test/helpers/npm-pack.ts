interface NpmPackEntry {
	readonly name: string;
	readonly files: readonly { readonly path: string }[];
}

/** npm 11 reports an array; npm 12 keys the same entries by package name. */
export function parseNpmPackOutput(stdout: string): readonly NpmPackEntry[] {
	const entries = JSON.parse(stdout) as NpmPackEntry[] | Record<string, NpmPackEntry>;
	return Array.isArray(entries) ? entries : Object.values(entries);
}
