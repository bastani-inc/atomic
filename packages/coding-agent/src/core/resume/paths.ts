import { resolve } from "node:path";
import { resolvePhysicalPath, resolvePhysicalPathAsync } from "../../utils/physical-path.ts";
import { unreadablePathError } from "../workspace/errors.ts";

export function canonicalizeWorktreePath(path: string): string {
	const absolute = resolve(path);
	try {
		return resolvePhysicalPath(absolute);
	} catch (error) {
		throw unreadablePathError(absolute, error);
	}
}

export async function canonicalizeWorktreePathAsync(path: string): Promise<string> {
	const absolute = resolve(path);
	try {
		return await resolvePhysicalPathAsync(absolute);
	} catch (error) {
		throw unreadablePathError(absolute, error);
	}
}

export type CanonicalSteps<T> = Generator<string, T, string>;

export type CanonicalPaths = (path: string) => Promise<string>;

export function canonicalPaths(): CanonicalPaths {
	const read = new Map<string, Promise<string>>();
	return (path) => {
		const absolute = resolve(path);
		let canonical = read.get(absolute);
		if (canonical === undefined) {
			canonical = canonicalizeWorktreePathAsync(absolute);
			read.set(absolute, canonical);
		}
		return canonical;
	};
}

export function runCanonicalSteps<T>(steps: CanonicalSteps<T>): T {
	let step = steps.next();
	while (!step.done) step = steps.next(canonicalizeWorktreePath(step.value));
	return step.value;
}

export async function runCanonicalStepsAsync<T>(
	steps: CanonicalSteps<T>,
	canonical: CanonicalPaths = canonicalPaths(),
): Promise<T> {
	let step = steps.next();
	while (!step.done) step = steps.next(await canonical(step.value));
	return step.value;
}
