import assert from "node:assert/strict";
import { describe, test } from "vitest";
import type { ShellDefinitions, ShellFunction } from "../src/core/shell-startup/definitions.ts";
import { deferredBashFunctions, replayedBashFunctions } from "../src/core/shell-startup/replay.ts";

/**
 * The first, direct reading of which functions a command gets and which of those wait for their first call: every
 * question re-reads every function's text. It is slow on large startup files but plainly right, so the shipped reading,
 * which reads each text once, must agree with it on any set of definitions.
 */
const WORD = /[A-Za-z0-9_.:+@%,-]+/g;
const READS_CALL_STACK = /\b(?:FUNCNAME|BASH_SOURCE|BASH_LINENO|caller)\b/;
const OWN_FRAMES = /\$\{FUNCNAME(?:\[[01]\])?\}|\$FUNCNAME\b(?!\[)/g;

function directReplayed(definitions: ShellDefinitions): ShellFunction[] {
	const byName = new Map(definitions.functions.map((fn) => [fn.name, fn]));
	const completion = new Set(definitions.completionFunctions);
	const roots = definitions.functions.filter((fn) => !completion.has(fn.name));
	const seen = new Set(roots.map((fn) => fn.name));
	const pending = [...roots.map((fn) => fn.definition), ...definitions.aliases.map((alias) => alias.value)];
	while (pending.length > 0) {
		for (const word of pending.pop()!.match(WORD) ?? []) {
			const fn = byName.get(word);
			if (fn === undefined || seen.has(word)) continue;
			seen.add(word);
			pending.push(fn.definition);
		}
	}
	return definitions.functions.filter((fn) => seen.has(fn.name));
}

function directDeferred(definitions: ShellDefinitions): ShellFunction[] {
	const replayed = directReplayed(definitions);
	const named = new Set<string>();
	for (const text of [
		...replayed.filter((fn) => !fn.name.startsWith("_")).map((fn) => fn.definition),
		...definitions.aliases.map((alias) => alias.value),
	])
		for (const word of text.match(WORD) ?? []) named.add(word);
	const words = new Map(replayed.map((fn) => [fn.name, new Set(fn.definition.match(WORD) ?? [])]));
	const stackBound = new Set(
		replayed.filter((fn) => READS_CALL_STACK.test(fn.definition.replace(OWN_FRAMES, ""))).map((fn) => fn.name),
	);
	for (let grew = true; grew; ) {
		grew = false;
		for (const fn of replayed) {
			if (stackBound.has(fn.name)) continue;
			if ([...(words.get(fn.name) ?? [])].some((word) => word !== fn.name && stackBound.has(word))) {
				stackBound.add(fn.name);
				grew = true;
			}
		}
	}
	return replayed.filter(
		(fn) =>
			fn.name.startsWith("_") &&
			!named.has(fn.name) &&
			!stackBound.has(fn.name) &&
			!READS_CALL_STACK.test(fn.definition),
	);
}

/** A small deterministic generator, so a failing case can be run again from its seed. */
function random(seed: number): () => number {
	let state = seed >>> 0 || 1;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 0x100000000;
	};
}

/** Startup files of `count` functions that call each other by name, read the call stack, complete and alias. */
function definitionsFor(seed: number, count: number): ShellDefinitions {
	const next = random(seed);
	const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
	const names = Array.from({ length: count }, (_, index) =>
		pick(["_", "__", "", "_omb_", "git_", "_git_"]).concat(`f${index}`),
	);
	const functions = names.map((name) => {
		const body: string[] = [];
		const calls = Math.floor(next() * 4);
		for (let call = 0; call < calls; call++) body.push(`${pick(names)} "$@"`);
		const stack = next();
		if (stack < 0.05) body.push(`echo "\${FUNCNAME[2]}"`);
		else if (stack < 0.1) body.push(`echo "\${FUNCNAME[1]}"`);
		else if (stack < 0.13) body.push('echo "$FUNCNAME"');
		else if (stack < 0.15) body.push(`echo "\${BASH_SOURCE[0]}"`);
		if (next() < 0.1) body.push(`"_git_$1"`);
		return { name, definition: `${name} () \n{ \n    ${body.join(";\n    ") || ":"}\n}` };
	});
	const completionFunctions = names.filter(() => next() < 0.3);
	const aliases = Array.from({ length: Math.floor(next() * 5) }, (_, index) => ({
		name: `a${index}`,
		value: next() < 0.5 ? pick(names) : `echo ${index}`,
	}));
	return {
		family: "bash",
		options: [],
		disabledBuiltins: [],
		functions,
		aliases,
		globalAliases: [],
		suffixAliases: [],
		functionPath: [],
		completionFunctions,
		removedAliases: [],
		removedFunctions: [],
		environment: [],
		removedEnvironment: [],
	};
}

const names = (functions: readonly ShellFunction[]) => functions.map((fn) => fn.name);

describe("which bash functions a command gets, and which wait for their first call", () => {
	test("agree with reading every function's text for each question, on 400 generated sets of startup files", () => {
		for (let seed = 1; seed <= 400; seed++) {
			const definitions = definitionsFor(seed, 5 + (seed % 60));
			assert.deepEqual(
				names(replayedBashFunctions(definitions)),
				names(directReplayed(definitions)),
				`seed ${seed}`,
			);
			assert.deepEqual(
				names(deferredBashFunctions(definitions)),
				names(directDeferred(definitions)),
				`seed ${seed}`,
			);
		}
	});

	test("a caller of a caller of a deep call-stack reader stays defined, however long the chain", () => {
		const chain = Array.from({ length: 200 }, (_, index) => ({
			name: `_link${index}`,
			definition:
				index === 0
					? `_link0 () \n{ \n    echo "\${FUNCNAME[2]}"\n}`
					: `_link${index} () \n{ \n    _link${index - 1}\n}`,
		}));
		const definitions = {
			...definitionsFor(1, 0),
			functions: [...chain, { name: "_free", definition: "_free () \n{ \n    :\n}" }],
		};

		assert.deepEqual(names(deferredBashFunctions(definitions)), ["_free"]);
	});
});
