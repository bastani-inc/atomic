/**
 * `atomic blockdiff create|apply|view|probe`: CLI front-end for the vendored Cognition blockdiff
 * engine in `@bastani/atomic-natives`. Keeps upstream's argument shapes so hosts and scripts can
 * create, apply, and inspect `.bdiff` files directly.
 */

import { resolve } from "node:path";
import type {
	BlockdiffApplyOptions,
	BlockdiffApplyResult,
	BlockdiffCapabilities,
	BlockdiffCreateOptions,
	BlockdiffCreateResult,
	BlockdiffEngine,
	BlockdiffViewResult,
} from "@bastani/atomic-natives";
import { APP_NAME } from "../config.js";
import { createModuleRequire } from "../utils/module-require.js";

interface NativeBlockdiffBinding {
	blockdiffProbe(directory: string): Promise<BlockdiffCapabilities>;
	blockdiffCreate(options: BlockdiffCreateOptions): Promise<BlockdiffCreateResult>;
	blockdiffApply(options: BlockdiffApplyOptions): Promise<BlockdiffApplyResult>;
	blockdiffView(
		inputPath: string,
		offset?: string | null,
		includeFormatted?: boolean | null,
	): Promise<BlockdiffViewResult>;
}

const NATIVE_PACKAGE = "@bastani/atomic-natives";

function loadNativeBlockdiff(): NativeBlockdiffBinding {
	const binding = createModuleRequire(import.meta.url)(NATIVE_PACKAGE) as Partial<NativeBlockdiffBinding>;
	if (
		typeof binding.blockdiffProbe !== "function" ||
		typeof binding.blockdiffCreate !== "function" ||
		typeof binding.blockdiffApply !== "function" ||
		typeof binding.blockdiffView !== "function"
	) {
		throw new Error("Atomic's native module does not export blockdiff bindings. Rebuild or reinstall Atomic.");
	}
	return binding as NativeBlockdiffBinding;
}

const ENGINES: readonly BlockdiffEngine[] = ["auto", "metadata-only", "clone-base", "content"];

const HELP = `Usage:
  ${APP_NAME} blockdiff create <bdiff_output> <target_file> [--base <base_file>] [--engine <mode>] [--verify] [--verbose] [--json]
  ${APP_NAME} blockdiff apply <bdiff_input> <target_file> [--base <base_file> | --no-base] [--expected-base-sha256 <hex>] [--verify] [--json]
  ${APP_NAME} blockdiff view <input_file> [offset] [--json]
  ${APP_NAME} blockdiff probe [dir] [--json]

Commands:
  create  Create a block-level diff (.bdiff) from <target_file>, optionally against --base <base_file>.
          Without --base, compactifies a sparse file by storing only its non-zero blocks (base_size=0).
          On probe-verified Linux XFS (reflink=1) and btrfs, create operates on filesystem metadata
          and reflinks changed blocks without reading file data; on probe-verified macOS APFS it
          compares where the files store each block and reads only blocks stored in different places.
          Windows, macOS HFS+, and other Linux filesystems use portable 4 KiB content diffing. Pass
          --verify to read back and SHA-256 hash the output before publishing so unreadable storage
          blocks fail immediately.
  apply   Rebuild <target_file> from <bdiff_input> and an optional --base <base_file>.
          Validates the .bdiff header and base file size (and optional SHA-256) before writing,
          builds into a temporary file, syncs it, and renames it atomically into place.
          On Linux and macOS, create and apply write only where the output's folder and every
          folder above it are owned by you or root and no other account can change them (a sticky
          folder such as /tmp is fine); otherwise they name the folder and the fix, and write nothing.
          Refuses a missing --base when header base_size > 0 unless --no-base is passed.
          WARNING: --no-base is a user assertion valid ONLY for self-contained compact diffs created
          without --base (such as upstream blockdiff's no-base output); passing it on a delta diff
          produces zeros for unchanged blocks.
  view    Inspect a .bdiff header and range table, or (on Linux) a regular file's FIEMAP extents.
          Pass an optional hex [offset] (such as 0x10000) to highlight the containing range.
  probe   Probe [dir] (default: current directory) and report filesystem capabilities and the
          blockdiff engine tier Atomic will choose for it.

Options:
  --base <path>                 Base file to diff against (create) or apply onto (apply)
  --no-base                     (apply) Apply without a base when header base_size == target_size
                                (ONLY for self-contained compact diffs created without --base)
  --engine <mode>               (create) auto (default), metadata-only (Linux XFS reflink=1 / btrfs,
                                macOS APFS),
                                or content (clone-base is reserved and unavailable in this release)
  --verify                      (create, apply) Read back and SHA-256 hash the output before publishing
  --verbose                     (create) Print detailed engine selection and fallback diagnostics
  --expected-base-sha256 <hex>  (apply) Require base file SHA-256 to match before writing output
  --json                        Print machine-readable JSON to stdout`;

export type BlockdiffCommand =
	| { readonly kind: "help" }
	| {
			readonly kind: "create";
			readonly bdiffOutput: string;
			readonly targetFile: string;
			readonly baseFile: string | undefined;
			readonly engine: BlockdiffEngine;
			readonly verify: boolean;
			readonly verbose: boolean;
			readonly json: boolean;
	  }
	| {
			readonly kind: "apply";
			readonly bdiffInput: string;
			readonly targetFile: string;
			readonly baseFile: string | undefined;
			readonly allowNoBase: boolean;
			readonly expectedBaseSha256: string | undefined;
			readonly verify: boolean;
			readonly json: boolean;
	  }
	| {
			readonly kind: "view";
			readonly inputFile: string;
			readonly offset: string | undefined;
			readonly json: boolean;
	  }
	| {
			readonly kind: "probe";
			readonly dir: string | undefined;
			readonly json: boolean;
	  }
	| { readonly kind: "error"; readonly message: string };

function readOptionValue(
	arg: string,
	flag: string,
	rest: readonly string[],
	index: number,
): { readonly value: string; readonly nextIndex: number } | { readonly error: string } {
	if (arg === flag) {
		const value = rest[index + 1];
		if (value === undefined) return { error: `${flag} requires a value.` };
		return { value, nextIndex: index + 1 };
	}
	return { value: arg.slice(flag.length + 1), nextIndex: index };
}

/** Parse the arguments after `blockdiff`. */
export function parseBlockdiffCommand(args: readonly string[]): BlockdiffCommand {
	const [command, ...rest] = args;
	if (command === undefined || command === "help" || args.includes("--help") || args.includes("-h")) {
		return { kind: "help" };
	}
	if (command !== "create" && command !== "apply" && command !== "view" && command !== "probe") {
		return { kind: "error", message: `Unknown command "${command}". Use create, apply, view, or probe.` };
	}

	let baseFile: string | undefined;
	let engine: BlockdiffEngine = "auto";
	let verify = false;
	let verbose = false;
	let allowNoBase = false;
	let expectedBaseSha256: string | undefined;
	let json = false;
	const positional: string[] = [];
	let endOfOptions = false;

	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index]!;
		if (!endOfOptions && arg === "--") {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && arg === "--json") {
			json = true;
			continue;
		}
		if (!endOfOptions && command === "create" && (arg === "--verbose" || arg === "-v")) {
			verbose = true;
			continue;
		}
		if (!endOfOptions && (command === "create" || command === "apply") && arg === "--verify") {
			verify = true;
			continue;
		}
		if (!endOfOptions && command === "apply" && arg === "--no-base") {
			allowNoBase = true;
			continue;
		}
		if (
			!endOfOptions &&
			(command === "create" || command === "apply") &&
			(arg === "--base" || arg.startsWith("--base="))
		) {
			const parsed = readOptionValue(arg, "--base", rest, index);
			if ("error" in parsed) return { kind: "error", message: parsed.error };
			baseFile = parsed.value;
			index = parsed.nextIndex;
			continue;
		}
		if (!endOfOptions && command === "create" && (arg === "--engine" || arg.startsWith("--engine="))) {
			const parsed = readOptionValue(arg, "--engine", rest, index);
			if ("error" in parsed) return { kind: "error", message: parsed.error };
			const matched = ENGINES.find((candidate) => candidate === parsed.value);
			if (matched === undefined) {
				return { kind: "error", message: `--engine must be one of ${ENGINES.join(", ")}.` };
			}
			engine = matched;
			index = parsed.nextIndex;
			continue;
		}
		if (
			!endOfOptions &&
			command === "apply" &&
			(arg === "--expected-base-sha256" || arg.startsWith("--expected-base-sha256="))
		) {
			const parsed = readOptionValue(arg, "--expected-base-sha256", rest, index);
			if ("error" in parsed) return { kind: "error", message: parsed.error };
			if (!/^[0-9a-fA-F]{64}$/u.test(parsed.value)) {
				return { kind: "error", message: "--expected-base-sha256 must be a 64-character hex SHA-256 digest." };
			}
			expectedBaseSha256 = parsed.value.toLowerCase();
			index = parsed.nextIndex;
			continue;
		}
		if (!endOfOptions && arg.startsWith("-")) {
			return { kind: "error", message: `Unknown option ${arg.split("=")[0]}.` };
		}
		positional.push(arg);
	}

	switch (command) {
		case "create":
			if (positional.length !== 2) {
				return { kind: "error", message: "create requires <bdiff_output> and <target_file>." };
			}
			return {
				kind: "create",
				bdiffOutput: positional[0]!,
				targetFile: positional[1]!,
				baseFile,
				engine,
				verify,
				verbose,
				json,
			};
		case "apply":
			if (positional.length !== 2) {
				return { kind: "error", message: "apply requires <bdiff_input> and <target_file>." };
			}
			if (allowNoBase && baseFile !== undefined) {
				return { kind: "error", message: "Cannot combine --base with --no-base." };
			}
			if (allowNoBase && expectedBaseSha256 !== undefined) {
				return { kind: "error", message: "Cannot combine --no-base with --expected-base-sha256." };
			}
			return {
				kind: "apply",
				bdiffInput: positional[0]!,
				targetFile: positional[1]!,
				baseFile,
				allowNoBase,
				expectedBaseSha256,
				verify,
				json,
			};
		case "view":
			if (positional.length < 1 || positional.length > 2) {
				return { kind: "error", message: "view requires <input_file> and an optional [offset]." };
			}
			return { kind: "view", inputFile: positional[0]!, offset: positional[1], json };
		case "probe":
			if (positional.length > 1) {
				return { kind: "error", message: "probe accepts at most one directory." };
			}
			return { kind: "probe", dir: positional[0], json };
	}
}

export interface BlockdiffCommandOptions {
	readonly cwd: string;
	readonly stdout?: (text: string) => void;
	readonly stderr?: (text: string) => void;
}

function formatBytes(bytes: number): string {
	const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] as const;
	if (bytes === 0) return "0 B";
	const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
	const scaled = bytes / 1024 ** exp;
	return exp === 0 ? `${Math.round(scaled)} B` : `${scaled.toFixed(1)} ${units[exp]}`;
}

function formatRangeCount(count: number): string {
	return count === 1 ? "1 range" : `${count} ranges`;
}

/** Run `atomic blockdiff <args>` and return the exit code: 0 on success, 1 on failure, 2 on bad usage. */
export async function runBlockdiffCommand(args: readonly string[], options: BlockdiffCommandOptions): Promise<number> {
	const stdout = options.stdout ?? ((text: string) => process.stdout.write(text));
	const stderr = options.stderr ?? ((text: string) => process.stderr.write(text));
	const command = parseBlockdiffCommand(args);

	if (command.kind === "help") {
		stdout(`${HELP}\n`);
		return 0;
	}
	if (command.kind === "error") {
		stderr(`Error: ${command.message} Use "${APP_NAME} blockdiff --help" for usage.\n`);
		return 2;
	}

	try {
		const native = loadNativeBlockdiff();
		switch (command.kind) {
			case "create": {
				const bdiffOutput = resolve(options.cwd, command.bdiffOutput);
				const targetFile = resolve(options.cwd, command.targetFile);
				const baseFile = command.baseFile === undefined ? undefined : resolve(options.cwd, command.baseFile);
				const result = await native.blockdiffCreate({
					bdiffOutput,
					targetFile,
					...(baseFile === undefined ? {} : { baseFile }),
					engine: command.engine,
					...(command.verify ? { verify: true } : {}),
				});
				if (command.json) {
					stdout(
						`${JSON.stringify({
							...result,
							bdiffOutput,
							targetFile,
							...(baseFile ? { baseFile } : {}),
						})}\n`,
					);
				} else {
					const { fallbackReason } = result;
					const fallbackNote = fallbackReason ? ` (fallbackReason: ${fallbackReason})` : "";
					const verifyNote = result.bdiffSha256 ? `, sha256=${result.bdiffSha256}` : "";
					stdout(
						`Created ${command.bdiffOutput} (${formatBytes(result.bdiffFileBytes)}, ${formatRangeCount(result.rangeCount)}, ${formatBytes(result.diffDataBytes)} diff data, engine=${result.engine}${verifyNote}${fallbackNote})\n`,
					);
					if (command.verbose && fallbackReason) {
						stdout(`Engine note: fell back to ${result.engine} (${fallbackReason})\n`);
					}
				}
				return 0;
			}
			case "apply": {
				const bdiffInput = resolve(options.cwd, command.bdiffInput);
				const targetFile = resolve(options.cwd, command.targetFile);
				const baseFile = command.baseFile === undefined ? undefined : resolve(options.cwd, command.baseFile);
				const result = await native.blockdiffApply({
					bdiffInput,
					targetFile,
					...(baseFile === undefined ? {} : { baseFile }),
					...(command.allowNoBase ? { allowNoBase: true } : {}),
					...(command.expectedBaseSha256 === undefined ? {} : { expectedBaseSha256: command.expectedBaseSha256 }),
					...(command.verify ? { verify: true } : {}),
				});
				if (command.json) {
					stdout(`${JSON.stringify({ ...result, bdiffInput, targetFile, ...(baseFile ? { baseFile } : {}) })}\n`);
				} else {
					const cloneNote = result.usedReflink ? "reflink" : "copy";
					const verifyNote = result.targetSha256 ? `, sha256=${result.targetSha256}` : "";
					stdout(
						`Applied ${command.bdiffInput} to ${command.targetFile} (${formatBytes(result.targetSize)}, ${formatRangeCount(result.rangeCount)}, ${cloneNote}${verifyNote})\n`,
					);
				}
				return 0;
			}
			case "view": {
				const inputFile = resolve(options.cwd, command.inputFile);
				const result = await native.blockdiffView(inputFile, command.offset, !command.json);
				if (command.json) {
					const { formatted: _formatted, ...payload } = result;
					stdout(`${JSON.stringify(payload)}\n`);
				} else {
					stdout(result.formatted ?? "");
				}
				return 0;
			}
			case "probe": {
				const directory = resolve(options.cwd, command.dir ?? ".");
				const report = await native.blockdiffProbe(directory);
				if (command.json) {
					stdout(`${JSON.stringify({ directory, ...report })}\n`);
				} else {
					const yesNo = (value: boolean) => (value ? "yes" : "no");
					stdout(
						`${[
							`Directory: ${directory}`,
							`Platform: ${report.platform} (${report.fsType})`,
							`Recommended engine: ${report.recommendedEngine}`,
							`Filesystem support: extent map=${yesNo(report.blockMap)}, whole-file clone=${yesNo(report.wholeFileClone)}, range clone=${yesNo(report.rangeClone)}`,
							`Block size: ${report.blockSize} B (filesystem cluster: ${report.clusterSize} B)`,
							...(report.reason ? [`Note: ${report.reason}`] : []),
						].join("\n")}\n`,
					);
				}
				return 0;
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const code =
			error instanceof Error && "code" in error && typeof (error as Error & { code?: unknown }).code === "string"
				? (error as Error & { code: string }).code
				: undefined;
		stderr(code ? `Error (${code}): ${message}\n` : `Error: ${message}\n`);
		return 1;
	}
}
