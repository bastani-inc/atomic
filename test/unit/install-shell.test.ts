import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { spawnSyncCollect } from "../helpers/runtime.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const installerPath = join(root, "install.sh");
const unixTest = process.platform === "win32" ? test.skip : test;
const systemSysctl = "/usr/sbin/sysctl";
const darwinRosettaFallbackTest =
	process.platform === "darwin" &&
	existsSync(systemSysctl) &&
	spawnSyncCollect([systemSysctl, "-in", "hw.optional.arm64"]).stdout.toString().trim() === "1"
		? test
		: test.skip;

const unixAssets = [
	"atomic-darwin-arm64.tar.gz",
	"atomic-darwin-x64.tar.gz",
	"atomic-linux-x64.tar.gz",
	"atomic-linux-arm64.tar.gz",
	"atomic-linux-x64-musl.tar.gz",
	"atomic-linux-arm64-musl.tar.gz",
] as const;

test("POSIX installer has valid sh syntax and declares the archive install contract", () => {
	if (process.platform !== "win32") {
		const shells = process.platform === "darwin" ? [["/bin/sh"], ["/bin/bash", "--posix"]] : [["/bin/sh"]];
		for (const shell of shells) {
			const syntax = spawnSyncCollect([...shell, "-n", installerPath]);
			assert.equal(syntax.exitCode, 0, `${shell.join(" ")}: ${syntax.stderr.toString()}`);
		}
	}

	const source = readFileSync(installerPath, "utf8");
	assert.ok(source.startsWith("#!/bin/sh\n"));
	for (const option of ["--ref <tag>", "--ref=<tag>", "-r <tag>", "--force", "--help"])
		assert.ok(source.includes(option));
	for (const variable of [
		"ATOMIC_INSTALL_DIR",
		"ATOMIC_BIN_DIR",
		"ATOMIC_VERSION",
		"ATOMIC_FORCE_INSTALL",
		"GITHUB_TOKEN",
		"GH_TOKEN",
	])
		assert.ok(source.includes(variable));
	for (const asset of unixAssets) assert.equal(source.split(asset).length - 1, 1, asset);
	for (const tool of ["curl", "wget", "sha256sum", "shasum", "openssl"])
		assert.match(source, new RegExp(`command -v ${tool}`, "u"));
	assert.doesNotMatch(source, /\bawk\b/u);
	assert.doesNotMatch(source, /\[\[|\]\]|\b(?:local|function)\s|pipefail|\$BASH|<\(|>\(/u);
	assert.doesNotMatch(source, /\b(?:npm|pnpm|yarn|bun|node|git|jq)(?:\.exe)?\b/iu);
	assert.match(source, /sysctl -in hw\.optional\.arm64/u);
	assert.match(source, /\/usr\/sbin\/sysctl -in hw\.optional\.arm64/u);
	assert.match(source, /\/etc\/alpine-release/u);
	assert.match(source, /ldd --version/u);
	assert.match(source, /CHECKSUM_MATCHES.*-eq 1/u);
	assert.match(source, /staged atomic --version check failed/u);
	assert.match(source, /installed atomic --version check failed/u);
	// Nothing under the install root changes before the archive is verified; only the lock is taken before that.
	assert.ok(source.indexOf("checksum verification failed") < source.indexOf('mv "$PAYLOAD_ROOT" "$VERSION_STAGE"'));
	assert.ok(source.indexOf("\nacquire_install_lock\n") < source.indexOf("\nINSTALLED_VERSION=\n"));
	assert.equal(source.match(/pwd -P/gu)?.length, 1);
	assert.match(source, /INSTALL_ROOT=\$\(normalize_absolute_path "\$INSTALL_ROOT" && printf '_'\)/u);
	assert.match(source, /BIN_DIR=\$\(normalize_absolute_path "\$BIN_DIR" && printf '_'\)/u);
	assert.match(source, /canonical_physical=\$\(CDPATH= cd -P "\$canonical_probe"[^\n]+&& pwd && printf '_'\)/u);
	assert.match(source, /PHYSICAL_INSTALL_ROOT=\$\(canonicalize_existing_prefix "\$INSTALL_ROOT" && printf '_'\)/u);
	assert.match(source, /PHYSICAL_BIN_PATH=\$\(canonicalize_existing_prefix "\$BIN_PATH" && printf '_'\)/u);
	assert.match(source, /case \$PHYSICAL_INSTALL_ROOT\/ in[\s\S]+"\$PHYSICAL_BIN_PATH\/"\*/u);
	assert.match(source, /\[ -d "\$BIN_PATH" \] && \[ ! -L "\$BIN_PATH" \]/u);
	assert.match(source, /REQUESTED_REF_ENCODED=\$\(percent_encode "\$REQUESTED_REF"\)/u);
	assert.match(source, /RELEASE_TAG_ENCODED=\$\(percent_encode "\$RELEASE_TAG"\)/u);
	assert.match(source, /percent_decode "\$resolved_url_tag"/u);
	assert.match(source, /VERSION_PATH=\$VERSIONS_DIR\/\$RELEASE_TAG_ENCODED/u);
	assert.match(source, /switch_current "versions\/\$RELEASE_TAG_ENCODED"/u);
	assert.match(source, /ln -s "\$1" "\$CURRENT_NEXT"/u);
	const containment = source.indexOf("ATOMIC_INSTALL_DIR cannot equal ATOMIC_BIN_DIR/atomic");
	const unexpectedLauncher = source.indexOf("ATOMIC_BIN_DIR/atomic is an unexpected directory");
	assert.ok(containment >= 0 && containment < source.indexOf("for required_command"));
	assert.ok(unexpectedLauncher >= 0 && unexpectedLauncher < source.indexOf("for required_command"));
});

function resolveExecutable(name: string): string {
	for (const directory of (process.env.PATH ?? "").split(delimiter)) {
		if (!directory) continue;
		const candidate = join(directory, name);
		if (existsSync(candidate)) return realpathSync(candidate);
	}
	throw new Error(`Required fixture command not found: ${name}`);
}

interface FixtureRelease {
	tag: string;
	encodedTag: string;
	assets: Map<string, string>;
	checksums: string;
}

interface InstallerFixture {
	workspace: string;
	home: string;
	tempRoot: string;
	installRoot: string;
	binDir: string;
	requestLog: string;
	upgradeLog: string;
	/** Every `intercom` invocation of a fixture launcher: `<version> <prompt|help|upgrade> ... stdin=<null|other>`. */
	intercomLog: string;
	tools: string;
	releases: Map<string, FixtureRelease>;
	cleanup(): void;
	run(options?: RunOptions): ReturnType<typeof spawnSyncCollect>;
	/**
	 * Run the installer on a pseudo-terminal through script(1); see `ttyScript`.
	 * `keystrokes` are typed into that terminal once `afterFile` is non-empty.
	 */
	runInTty(
		options?: RunOptions,
		keystrokes?: { afterFile: string; keys: string },
	): ReturnType<typeof spawnSyncCollect>;
}

interface RunOptions {
	args?: readonly string[];
	script?: string;
	downloader?: "curl" | "wget";
	wgetKind?: "gnu" | "busybox";
	os?: string;
	arch?: string;
	arm64Sysctl?: string;
	libc?: string;
	sysctl?: boolean;
	ldd?: boolean;
	environment?: Record<string, string | undefined>;
	pathEntries?: readonly string[];
	umask?: string;
	/** Run the installer as `curl ... | sh` does: the script is the shell's standard input. */
	piped?: boolean;
}

interface PreparedRun {
	command: string[];
	env: Record<string, string | undefined>;
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * script(1) gives the installer a real terminal on stdout. macOS/BSD script
 * takes the command as trailing arguments; util-linux script takes `-c` and
 * only returns the child's status with `-e`. BusyBox script supports neither
 * form reliably, so hosts without one of those two skip the terminal tests.
 *
 * util-linux runs `-c` through `$SHELL`, and the terminal tests set `SHELL`
 * to whatever rc-file hint they want the installer to print (zsh on a host
 * that may not have zsh). `command` therefore re-exports the intended value
 * inside the command line and `env` points script itself at /bin/sh.
 */
type TtyScript = {
	command(argv: readonly string[], shell: string): string[];
	env(env: Record<string, string | undefined>): Record<string, string | undefined>;
};

function findTtyScript(): TtyScript | undefined {
	if (process.platform === "win32") return undefined;
	let script: string;
	try {
		script = resolveExecutable("script");
	} catch {
		return undefined;
	}
	if (process.platform === "darwin" || process.platform === "freebsd") {
		return { command: (argv) => [script, "-q", "/dev/null", ...argv], env: (env) => env };
	}
	const version = spawnSyncCollect([script, "--version"]);
	if (!version.stdout.toString().includes("util-linux")) return undefined;
	return {
		command: (argv, shell) => [
			script,
			"-qec",
			`SHELL=${shellQuote(shell)} ${argv.map(shellQuote).join(" ")}`,
			"/dev/null",
		],
		env: (env) => ({ ...env, SHELL: "/bin/sh" }),
	};
}

const ttyScript = findTtyScript();
const ttyTest = ttyScript === undefined ? test.skip : test;
if (ttyScript === undefined) {
	test.skip("interactive installer output needs a BSD or util-linux script(1) on this host", () => {});
}

function writeExecutable(path: string, source: string): void {
	writeFileSync(path, source);
	chmodSync(path, 0o755);
}

/**
 * The fixture `atomic`. `intercom` behaves by release: 0.9.41 predates the `intercom` command and reads any
 * `intercom ...` invocation as a prompt; 0.9.71 has `intercom` without `upgrade`; later releases list
 * `atomic intercom upgrade` in `intercom --help`. Every `intercom` call is logged with whether its standard input is
 * /dev/null, and ATOMIC_FIXTURE_UPGRADE_DRAIN_STDIN makes the upgrade read its standard input to the end.
 */
function fixtureLauncher(tag: string): string {
	return [
		"#!/bin/sh",
		`version='${tag}'`,
		'case "$1" in --internal-*) echo "unknown option: $1" >&2; exit 64 ;; esac',
		'if [ "$ATOMIC_FIXTURE_FAIL_STAGED_VERSION" = "$version" ]; then exit 17; fi',
		'case "$0" in',
		"  *atomic-install.*) ;;",
		'  *) if [ "$ATOMIC_FIXTURE_FAIL_FINAL_VERSION" = "$version" ]; then exit 23; fi ;;',
		"esac",
		'if [ "$1" = --version ]; then printf \'%s\\n\' "$version"; exit 0; fi',
		'if [ "$1" = intercom ]; then',
		"  if [ /dev/stdin -ef /dev/null ]; then stdin=null; else stdin=other; fi",
		'  case "$version" in',
		"    0.9.41)",
		'      printf \'%s prompt %s stdin=%s\\n\' "$version" "$*" "$stdin" >> "$ATOMIC_FIXTURE_INTERCOM_LOG"',
		"      printf '%s\\n' 'No API key found for the selected model.' >&2",
		"      exit 1 ;;",
		"  esac",
		'  if [ "$2" = --help ]; then',
		'    printf \'%s help stdin=%s\\n\' "$version" "$stdin" >> "$ATOMIC_FIXTURE_INTERCOM_LOG"',
		"    printf '%s\\n' 'Usage:' '  atomic intercom status' '  atomic intercom restart'",
		"    if [ \"$version\" != 0.9.71 ]; then printf '%s\\n' '  atomic intercom upgrade'; fi",
		"    printf '\\n%s\\n' 'Commands:'",
		"    exit 0",
		"  fi",
		'  if [ "$2" = upgrade ]; then',
		'    printf \'%s upgrade stdin=%s\\n\' "$version" "$stdin" >> "$ATOMIC_FIXTURE_INTERCOM_LOG"',
		"    if [ \"$version\" = 0.9.71 ]; then printf '%s\\n' 'Unknown intercom command \"upgrade\".' >&2; exit 1; fi",
		'    printf \'%s %s\\n\' "$version" "$0" >> "$ATOMIC_FIXTURE_UPGRADE_LOG"',
		'    if [ "$ATOMIC_FIXTURE_UPGRADE_DRAIN_STDIN" = 1 ]; then cat >/dev/null; fi',
		"    if [ \"$ATOMIC_FIXTURE_UPGRADE_FAIL\" = 1 ]; then printf '%s\\n' 'Error: fixture broker did not exit' >&2; exit 1; fi",
		"    exit 0",
		"  fi",
		"fi",
		"printf '%s\\n' \"$version:$*\"",
		"",
	].join("\n");
}

function createArchive(workspace: string, tag: string, asset: string): { path: string; checksum: string } {
	const encodedTag = encodeURIComponent(tag);
	const sourceRoot = join(workspace, `payload-${encodedTag}-${asset}`);
	const payload = join(sourceRoot, "atomic");
	const directories = [
		sourceRoot,
		payload,
		join(payload, "builtin"),
		join(payload, "node_modules"),
		join(payload, "node_modules", "fixture"),
	];
	mkdirSync(join(payload, "builtin"), { recursive: true });
	mkdirSync(join(payload, "node_modules", "fixture"), { recursive: true });
	for (const directory of directories) chmodSync(directory, 0o755);
	writeExecutable(join(payload, "atomic"), fixtureLauncher(tag));
	const regularFiles = [
		[join(payload, "package.json"), JSON.stringify({ name: "@bastani/atomic", version: tag })],
		[join(payload, "app.js"), `fixture-${tag}`],
		[join(payload, "native-modifiers.js"), `modifiers-${tag}`],
		[join(payload, "native-module-path.js"), `module-path-${tag}`],
		[join(payload, "native-platform.js"), `platform-${tag}`],
		[join(payload, "builtin", "payload.txt"), `builtin-${tag}`],
		[join(payload, "node_modules", "fixture", "payload.txt"), `modules-${tag}`],
		[join(payload, "asset.txt"), asset],
	] as const;
	for (const [file, content] of regularFiles) {
		writeFileSync(file, content);
		chmodSync(file, 0o644);
	}

	const archive = join(workspace, `${encodedTag}-${asset}`);
	const result = spawnSyncCollect([resolveExecutable("tar"), "-czf", archive, "-C", sourceRoot, "atomic"], {
		env: { ...process.env, COPYFILE_DISABLE: "1", COPY_EXTENDED_ATTRIBUTES_DISABLE: "1" },
	});
	assert.equal(result.exitCode, 0, result.stderr.toString());
	const checksum = createHash("sha256").update(readFileSync(archive)).digest("hex");
	rmSync(sourceRoot, { recursive: true, force: true });
	return { path: archive, checksum };
}

unixTest("fixture release archives pin payload modes independent of the ambient umask", () => {
	const workspace = mkdtempSync(join(tmpdir(), "atomic-sh-archive-modes-"));
	try {
		const archive = createArchive(workspace, "1.0.0", "atomic-linux-x64.tar.gz");
		const listing = spawnSyncCollect([resolveExecutable("tar"), "-tvzf", archive.path]);
		assert.equal(listing.exitCode, 0, listing.stderr.toString());
		const rows = listing.stdout.toString().split("\n");
		for (const [member, mode] of [
			["atomic/", "drwxr-xr-x"],
			["atomic/builtin/", "drwxr-xr-x"],
			["atomic/package.json", "-rw-r--r--"],
			["atomic/atomic", "-rwxr-xr-x"],
		] as const) {
			const row = rows.find((candidate) => candidate.trimEnd().endsWith(` ${member}`));
			assert.ok(row, `missing archive member ${member}`);
			assert.equal(row.slice(0, 10), mode, member);
		}
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

function addRelease(fixture: InstallerFixture, tag: string): FixtureRelease {
	const assets = new Map<string, string>();
	const rows: string[] = [];
	for (const asset of unixAssets) {
		const archive = createArchive(fixture.workspace, tag, asset);
		assets.set(asset, archive.path);
		rows.push(`${archive.checksum}  ${asset}`);
	}
	const release = { tag, encodedTag: encodeURIComponent(tag), assets, checksums: `${rows.join("\n")}\n` };
	fixture.releases.set(tag, release);
	return release;
}

function shellExpansion(expression: string): string {
	return ["$", `{${expression}}`].join("");
}

// A testing-only base that ATOMIC_RELEASE_BASE_URL can point at; the fixture
// downloaders serve it exactly like the GitHub download base.
const overrideReleaseBase = "http://127.0.0.1:1/fake-releases";
const overrideReleaseBaseQuoted = overrideReleaseBase.replaceAll(".", "\\.").replaceAll("/", "\\/");

/**
 * A shell function the fixture downloaders answer GitHub web and API requests with: `respond <status> <body>`
 * writes the status, headers and body the way the real downloader would, so the installer's status handling runs.
 * `ATOMIC_FIXTURE_API_STATUS` makes the API answer 403 (rate limited) or 404; `ATOMIC_FIXTURE_WEB_FAIL=1` makes the
 * github.com release page unreachable.
 */
function fixtureResponder(downloader: "curl" | "wget"): string[] {
	const headers = [
		`[ "$1" = 403 ] && [ "${shellExpansion("ATOMIC_FIXTURE_API_STATUS:-")}" = 403 ] && printf 'x-ratelimit-remaining: 0\\r\\n'`,
	];
	if (downloader === "curl")
		return [
			"write_status() {",
			"    case $write_out in",
			`        *http_code*url_effective*) printf '%s %s' "$1" "${shellExpansion("effective_url:-$url")}" ;;`,
			"        *http_code*) printf '%s' \"$1\" ;;",
			"    esac",
			"}",
			"respond() {",
			'    if [ -n "$header_out" ]; then { printf \'HTTP/2 %s\\r\\n\' "$1"; ' +
				headers[0] +
				'; } > "$header_out"; fi',
			'    case $1 in 2*) ;; *) if [ "$fail_mode" = 1 ]; then write_status "$1"; exit 22; fi ;; esac',
			'    if [ -n "$output" ]; then printf \'%s\' "$2" > "$output"; else printf \'%s\' "$2"; fi',
			'    write_status "$1"',
			"    exit 0",
			"}",
		];
	return [
		"respond() {",
		// BusyBox wget reports a failed request only as `server returned error`, without its headers or body.
		`    if [ "${shellExpansion("ATOMIC_FIXTURE_WGET_KIND:-gnu")}" = busybox ]; then case $1 in 2*) ;; *) printf 'wget: server returned error: HTTP/1.1 %s Error\\n' "$1" >&2; exit 1 ;; esac; fi`,
		'    if [ "$server_response" = 1 ] || [ "$spider" = 1 ]; then { printf \'  HTTP/1.1 %s\\n\' "$1"; ' +
			headers[0] +
			"; } >&2; fi",
		"    case $1 in 2*) ;; *) exit 8 ;; esac",
		'    [ "$spider" = 1 ] && exit 0',
		'    if [ -n "$output" ] && [ "$output" != - ]; then printf \'%s\' "$2" > "$output"; else printf \'%s\' "$2"; fi',
		"    exit 0",
		"}",
	];
}

/**
 * The release probe: a HEAD of a release's SHA256SUMS on github.com, which answers 302 to the file storage when the
 * release exists and 404 when it does not. `ATOMIC_FIXTURE_WEB_FAIL=1` makes github.com give no answer.
 */
function fixtureReleaseProbe(downloader: "curl" | "wget"): string[] {
	const probing = downloader === "curl" ? '[ "$head" = 1 ] && [ "$fail_mode" = 0 ]' : '[ "$spider" = 1 ]';
	const networkFailure =
		downloader === "curl" ? "case $write_out in *http_code*) printf 000 ;; esac; exit 6" : "exit 4";
	const found =
		downloader === "curl" ? "respond 302 ''" : "printf '  HTTP/1.1 302 Found\\n  HTTP/1.1 200 OK\\n' >&2; exit 0";
	return [
		"case $url in",
		"    https://github.com/bastani-inc/atomic/releases/download/*/SHA256SUMS)",
		`        if ${probing}; then`,
		`            [ "${shellExpansion("ATOMIC_FIXTURE_WEB_FAIL:-0")}" = 1 ] && { ${networkFailure}; }`,
		`            probe_rest=${shellExpansion("url%/*")}`,
		`            if [ -f "$ATOMIC_FIXTURE_RELEASES/${shellExpansion("probe_rest##*/")}/SHA256SUMS" ]; then ${found}; else respond 404 'Not Found'; fi`,
		"        fi",
		"        ;;",
		"esac",
	];
}

/** The GitHub REST API routes of the fixture downloaders. */
function fixtureGithubRoutes(downloader: "curl" | "wget"): string[] {
	const apiFailure = downloader === "curl" ? "exit 22" : "exit 1";
	const apiStatus = [
		`        case "${shellExpansion("ATOMIC_FIXTURE_API_STATUS:-")}" in`,
		'            403) respond 403 \'{"message":"API rate limit exceeded for 203.0.113.7. (But here\\u0027s the good news: Authenticated requests get a higher rate limit.)"}\' ;;',
		'            404) respond 404 \'{"message":"Not Found"}\' ;;',
		"        esac",
	];
	return [
		"    https://api.github.com/repos/bastani-inc/atomic/releases/latest)",
		`        [ "${shellExpansion("ATOMIC_FIXTURE_FAIL_API:-0")}" = 1 ] && ${apiFailure}`,
		...apiStatus,
		`        respond 200 "$(printf '{"tag_name":"%s"}' "$ATOMIC_FIXTURE_LATEST_TAG")"`,
		"        ;;",
		"    https://api.github.com/repos/bastani-inc/atomic/releases/tags/*)",
		`        [ "${shellExpansion("ATOMIC_FIXTURE_FAIL_API:-0")}" = 1 ] && ${apiFailure}`,
		...apiStatus,
		`        tag=${shellExpansion("url##*/")}`,
		`        respond 200 "$(printf '{"tag_name":"%s"}' "${shellExpansion("ATOMIC_FIXTURE_TAGS_TAG:-$tag")}")"`,
		"        ;;",
	];
}

const curlWrapper = [
	"#!/bin/sh",
	"output=",
	"head=0",
	"url=",
	"write_out=",
	"header_out=",
	"fail_mode=0",
	'for argument in "$@"; do printf \'ARGV %s\\n\' "$argument" >> "$ATOMIC_FIXTURE_LOG"; done',
	...fixtureResponder("curl"),
	'while [ "$#" -gt 0 ]; do',
	"    case $1 in --*) ;; -*f*) fail_mode=1 ;; esac",
	"    case $1 in",
	"        -o) shift; output=$1 ;;",
	"        -w) shift; write_out=$1 ;;",
	"        -D) shift; header_out=$1 ;;",
	`        -H) shift; header=$1; case $header in @*) header_file=${shellExpansion("header#@")}; mode=$($ATOMIC_FIXTURE_REAL_STAT -c '%a' "$header_file" 2>/dev/null || $ATOMIC_FIXTURE_REAL_STAT -f '%Lp' "$header_file"); printf 'AUTH_MODE %s\\n' "$mode" >> "$ATOMIC_FIXTURE_LOG"; while IFS= read -r header_line || [ -n "$header_line" ]; do printf 'HEADER %s\\n' "$header_line" >> "$ATOMIC_FIXTURE_LOG"; done < "$header_file" ;; *) printf 'HEADER %s\\n' "$header" >> "$ATOMIC_FIXTURE_LOG" ;; esac ;;`,
	"        -*I*) head=1 ;;",
	"        -*) ;;",
	"        *) url=$1 ;;",
	"    esac",
	"    shift",
	"done",
	`if [ "$head" = 1 ]; then printf 'HEAD %s\\n' "$url" >> "$ATOMIC_FIXTURE_LOG"; else printf 'GET %s\\n' "$url" >> "$ATOMIC_FIXTURE_LOG"; fi`,
	...fixtureReleaseProbe("curl"),
	"case $url in",
	"    https://github.com/bastani-inc/atomic/releases/latest)",
	`        [ "${shellExpansion("ATOMIC_FIXTURE_REDIRECT_FAIL:-0")}" = 1 ] && exit 22`,
	`        printf 'https://github.com/bastani-inc/atomic/releases/tag/%s' "$ATOMIC_FIXTURE_LATEST_TAG"`,
	"        ;;",
	...fixtureGithubRoutes("curl"),
	`    https://github.com/bastani-inc/atomic/releases/download/*/*|${overrideReleaseBase}/*/*)`,
	`        name=${shellExpansion("url##*/")}`,
	`        rest=${shellExpansion("url%/*")}`,
	`        tag=${shellExpansion("rest##*/")}`,
	`        [ "${shellExpansion("ATOMIC_FIXTURE_FAIL_FILE:-")}" = "$name" ] && exit 22`,
	`        source=$ATOMIC_FIXTURE_RELEASES/$tag/$name`,
	'        if [ "$head" = 1 ]; then',
	`            size=$(wc -c < "$source")`,
	`            printf 'HTTP/2 200\\r\\ncontent-length: %s\\r\\n\\r\\n' "$((size + 0))" > "${shellExpansion("output:-/dev/stdout")}"`,
	"            exit 0",
	"        fi",
	// The stalled downloader records its own PID and ignores SIGHUP, as a real
	// terminal never hangs up the orphan of an exited installer; only an explicit
	// kill from the installer's cleanup can end it.
	`        if [ "${shellExpansion("ATOMIC_FIXTURE_STALL_FILE:-")}" = "$name" ]; then`,
	`            printf '%s\\n' "$$" > "$ATOMIC_FIXTURE_STALL_PID"`,
	"            trap '' HUP",
	"            exec sleep 60",
	"        fi",
	`        /bin/cp "$source" "$output"`,
	"        ;;",
	"    *) exit 22 ;;",
	"esac",
].join("\n");

const wgetWrapper = [
	"#!/bin/sh",
	"output=",
	"spider=0",
	"server_response=0",
	"url=",
	'for argument in "$@"; do printf \'ARGV %s\\n\' "$argument" >> "$ATOMIC_FIXTURE_LOG"; done',
	...fixtureResponder("wget"),
	`if [ "${shellExpansion("1:-")}" = --version ]; then`,
	`    case "${shellExpansion("ATOMIC_FIXTURE_WGET_KIND:-gnu")}" in`,
	"        gnu) printf '%s\\n' 'GNU Wget 1.21.3'; exit 0 ;;",
	"        *) printf '%s\\n' 'BusyBox wget' >&2; exit 1 ;;",
	"    esac",
	"fi",
	`if [ -n "${shellExpansion("WGETRC:-")}" ]; then`,
	`    mode=$($ATOMIC_FIXTURE_REAL_STAT -c '%a' "$WGETRC" 2>/dev/null || $ATOMIC_FIXTURE_REAL_STAT -f '%Lp' "$WGETRC")`,
	`    printf 'AUTH_MODE %s\\n' "$mode" >> "$ATOMIC_FIXTURE_LOG"`,
	`    while IFS= read -r config_line || [ -n "$config_line" ]; do case $config_line in 'header = '*) printf 'HEADER %s\\n' "${shellExpansion("config_line#header = ")}" >> "$ATOMIC_FIXTURE_LOG" ;; esac; done < "$WGETRC"`,
	"fi",
	'while [ "$#" -gt 0 ]; do',
	"    case $1 in",
	"        -O) shift; output=$1 ;;",
	"        --spider) spider=1 ;;",
	"        -S) server_response=1 ;;",
	"        -q) ;;",
	`        --header=*) printf 'HEADER %s\\n' "${shellExpansion("1#--header=")}" >> "$ATOMIC_FIXTURE_LOG" ;;`,
	"        -*) ;;",
	"        *) url=$1 ;;",
	"    esac",
	"    shift",
	"done",
	`if [ "$spider" = 1 ]; then printf 'HEAD %s\\n' "$url" >> "$ATOMIC_FIXTURE_LOG"; else printf 'GET %s\\n' "$url" >> "$ATOMIC_FIXTURE_LOG"; fi`,
	...fixtureReleaseProbe("wget"),
	"case $url in",
	"    https://github.com/bastani-inc/atomic/releases/latest)",
	'        [ "$spider" = 1 ] || exit 1',
	`        [ "${shellExpansion("ATOMIC_FIXTURE_REDIRECT_FAIL:-0")}" = 1 ] && exit 1`,
	`        printf '  Location: https://github.com/bastani-inc/atomic/releases/tag/%s [following]\\n' "$ATOMIC_FIXTURE_LATEST_TAG" >&2`,
	"        ;;",
	...fixtureGithubRoutes("wget"),
	`    https://github.com/bastani-inc/atomic/releases/download/*/*|${overrideReleaseBase}/*/*)`,
	`        name=${shellExpansion("url##*/")}`,
	`        rest=${shellExpansion("url%/*")}`,
	`        tag=${shellExpansion("rest##*/")}`,
	`        [ "${shellExpansion("ATOMIC_FIXTURE_FAIL_FILE:-")}" = "$name" ] && exit 1`,
	`        source=$ATOMIC_FIXTURE_RELEASES/$tag/$name`,
	'        if [ "$spider" = 1 ]; then',
	`            size=$(wc -c < "$source")`,
	`            printf '  HTTP/1.1 200 OK\\n  Content-Length: %s\\n' "$((size + 0))" >&2`,
	"            exit 0",
	"        fi",
	`        if [ "${shellExpansion("ATOMIC_FIXTURE_STALL_FILE:-")}" = "$name" ]; then`,
	`            printf '%s\\n' "$$" > "$ATOMIC_FIXTURE_STALL_PID"`,
	"            trap '' HUP",
	"            exec sleep 60",
	"        fi",
	`        /bin/cp "$source" "$output"`,
	"        ;;",
	"    *) exit 1 ;;",
	"esac",
].join("\n");

function createFixture(): InstallerFixture {
	const workspace = mkdtempSync(join(tmpdir(), "atomic-sh-installer-"));
	const home = join(workspace, "home");
	const tempRoot = join(workspace, "tmp");
	const installRoot = join(workspace, "install root");
	const binDir = join(workspace, "bin root");
	const requestLog = join(workspace, "requests.log");
	const upgradeLog = join(workspace, "upgrade.log");
	const intercomLog = join(workspace, "intercom.log");
	const tools = join(workspace, "tools");
	const releasesRoot = join(workspace, "releases");
	mkdirSync(home);
	mkdirSync(tempRoot);
	mkdirSync(tools);
	mkdirSync(releasesRoot);
	writeFileSync(requestLog, "");

	for (const command of [
		"tar",
		"mkdir",
		"chmod",
		"ln",
		"rm",
		"rmdir",
		"cat",
		"cp",
		"readlink",
		"gzip",
		"wc",
		"sleep",
		// Without /proc (macOS), the installer reads a lock owner's start time with ps and tr.
		...(existsSync("/proc/self") ? [] : ["ps", "tr"]),
	]) {
		const source = resolveExecutable(command);
		symlinkSync(source, join(tools, command));
	}
	writeExecutable(
		join(tools, "mv"),
		[
			"#!/bin/sh",
			// mv -T (GNU, BusyBox) and mv -h (BSD) rename a link over a link to a directory; match the operands after it.
			"mv_flag=",
			`case "$1" in -T|-h) [ -z "${shellExpansion("ATOMIC_FIXTURE_MV_PLAIN:-")}" ] || { printf 'mv: illegal option -- %s\\n' "$1" >&2; exit 64; }; mv_flag=$1; shift ;; esac`,
			`case "${shellExpansion("ATOMIC_FIXTURE_FAIL_RESTORE:-")}:$1:$2" in`,
			"    bin-always:*/.atomic-backup-*:*/atomic) printf '%s\\n' 'fixture restore failure' >&2; exit 71 ;;",
			"    bin-once:*/.atomic-backup-*:*/atomic)",
			"        if [ ! -e \"$ATOMIC_FIXTURE_RESTORE_MARKER\" ]; then : > \"$ATOMIC_FIXTURE_RESTORE_MARKER\"; printf '%s\\n' 'fixture one-shot restore failure' >&2; exit 71; fi",
			"        ;;",
			"esac",
			'if [ -n "$mv_flag" ]; then "$ATOMIC_FIXTURE_REAL_MV" "$mv_flag" "$@" || exit $?; else "$ATOMIC_FIXTURE_REAL_MV" "$@" || exit $?; fi',
			`case "${shellExpansion("ATOMIC_FIXTURE_SIGNAL_AFTER_MOVE:-")}:$2" in`,
			"    version-backup:*/versions/.backup-*|version-install:*/versions/[!.]*|current-backup:*/.current-backup-*|current-install:*/current|bin-backup:*/.atomic-backup-*|bin-install:*/atomic)",
			'        if [ ! -e "$ATOMIC_FIXTURE_SIGNAL_MARKER" ]; then',
			'            : > "$ATOMIC_FIXTURE_SIGNAL_MARKER"',
			`            kill -"${shellExpansion("ATOMIC_FIXTURE_SIGNAL:-TERM")}" "$PPID"`,
			"        fi",
			"        ;;",
			"esac",
		].join("\n"),
	);
	let checksumCommand: "sha256sum" | "shasum";
	try {
		checksumCommand = "sha256sum";
		symlinkSync(resolveExecutable(checksumCommand), join(tools, checksumCommand));
	} catch {
		checksumCommand = "shasum";
		symlinkSync(resolveExecutable(checksumCommand), join(tools, checksumCommand));
	}
	assert.ok(checksumCommand);

	writeExecutable(
		join(tools, "uname"),
		'#!/bin/sh\ncase "$1" in -s) printf \'%s\\n\' "$ATOMIC_FIXTURE_OS" ;; -m) printf \'%s\\n\' "$ATOMIC_FIXTURE_ARCH" ;; *) exit 1 ;; esac\n',
	);
	writeExecutable(
		join(tools, "sysctl"),
		`#!/bin/sh\nprintf '%s\\n' "${shellExpansion("ATOMIC_FIXTURE_ARM64_SYSCTL:-0")}"\n`,
	);
	writeExecutable(join(tools, "ldd"), `#!/bin/sh\nprintf '%s\\n' "${shellExpansion("ATOMIC_FIXTURE_LIBC:-glibc")}"\n`);
	writeExecutable(join(tools, "curl"), curlWrapper);
	writeExecutable(join(tools, "wget"), wgetWrapper);

	const releases = new Map<string, FixtureRelease>();
	const prepare = (options: RunOptions): PreparedRun => {
		const downloader = options.downloader ?? "curl";
		const runTools = join(workspace, `tools-${downloader}-${Math.random().toString(16).slice(2)}`);
		mkdirSync(runTools);
		for (const entry of readdirSync(tools)) {
			if ((entry === "curl" || entry === "wget") && entry !== downloader) continue;
			if (entry === "ldd" && options.ldd === false) continue;
			if (entry === "sysctl" && options.sysctl === false) continue;
			symlinkSync(realpathSync(join(tools, entry)), join(runTools, entry));
		}
		for (const release of releases.values()) {
			const releaseDir = join(releasesRoot, release.encodedTag);
			rmSync(releaseDir, { recursive: true, force: true });
			mkdirSync(releaseDir, { recursive: true });
			for (const [asset, archive] of release.assets) symlinkSync(archive, join(releaseDir, asset));
			writeFileSync(join(releaseDir, "SHA256SUMS"), release.checksums);
		}
		const env: Record<string, string | undefined> = {
			...process.env,
			PATH: [...(options.pathEntries ?? []), runTools].join(delimiter),
			HOME: home,
			TMPDIR: tempRoot,
			ATOMIC_INSTALL_DIR: installRoot,
			ATOMIC_BIN_DIR: binDir,
			ATOMIC_VERSION: undefined,
			ATOMIC_RELEASE_BASE_URL: undefined,
			GITHUB_TOKEN: undefined,
			GH_TOKEN: undefined,
			ATOMIC_FIXTURE_LOG: requestLog,
			ATOMIC_FIXTURE_UPGRADE_LOG: upgradeLog,
			ATOMIC_FIXTURE_INTERCOM_LOG: intercomLog,
			ATOMIC_FIXTURE_RELEASES: releasesRoot,
			ATOMIC_FIXTURE_REAL_MV: resolveExecutable("mv"),
			WGETRC: undefined,
			ATOMIC_FIXTURE_REAL_STAT: resolveExecutable("stat"),
			ATOMIC_FIXTURE_RESTORE_MARKER: join(runTools, "restore-failed"),
			ATOMIC_FIXTURE_SIGNAL_MARKER: join(runTools, "signal-sent"),
			ATOMIC_FIXTURE_STALL_PID: join(runTools, "stalled-download.pid"),
			ATOMIC_FIXTURE_LATEST_TAG: "2.0.0",
			ATOMIC_FIXTURE_OS: options.os ?? "Linux",
			ATOMIC_FIXTURE_ARCH: options.arch ?? "x86_64",
			ATOMIC_FIXTURE_WGET_KIND: options.wgetKind ?? "gnu",
			ATOMIC_FIXTURE_ARM64_SYSCTL: options.arm64Sysctl ?? "0",
			ATOMIC_FIXTURE_LIBC: options.libc ?? "ldd (GNU libc) 2.36",
			...options.environment,
		};
		const installerArguments = [options.script ?? installerPath, ...(options.args ?? [])];
		const command = options.piped
			? ["/bin/sh", "-s", "--", ...(options.args ?? [])]
			: options.umask === undefined
				? ["/bin/sh", ...installerArguments]
				: ["/bin/sh", "-c", `umask ${options.umask}; exec /bin/sh "$0" "$@"`, ...installerArguments];
		return { command, env };
	};
	// A terminal run looks like an interactive UTF-8 shell unless a test says otherwise.
	// Keystrokes arrive through a real pipe: macOS script(1) rejects the socket pair
	// Node uses for a piped stdin, and a shell producer keeps the timing in-process.
	const prepareTty = (options: RunOptions, keystrokes?: { afterFile: string; keys: string }): PreparedRun => {
		assert.ok(ttyScript, "terminal runs need script(1)");
		const prepared = prepare({
			...options,
			environment: {
				TERM: "xterm-256color",
				LANG: "en_US.UTF-8",
				LC_ALL: undefined,
				LC_CTYPE: undefined,
				NO_COLOR: undefined,
				CI: undefined,
				SHELL: "/bin/zsh",
				...options.environment,
			},
		});
		const terminal = ttyScript.command(prepared.command, prepared.env.SHELL ?? "/bin/sh");
		const env = ttyScript.env(prepared.env);
		if (keystrokes === undefined) return { command: terminal, env };
		const octal = [...keystrokes.keys].map((key) => `\\${key.codePointAt(0)?.toString(8).padStart(3, "0")}`).join("");
		const typist = [
			"waited=0",
			'while [ ! -s "$0" ] && [ "$waited" -lt 200 ]; do sleep 0.05; waited=$((waited + 1)); done',
			"sleep 0.25",
			`printf '${octal}'`,
		].join("; ");
		return {
			command: ["/bin/sh", "-c", `{ ${typist}; } | ${terminal.map(shellQuote).join(" ")}`, keystrokes.afterFile],
			env,
		};
	};
	const fixture: InstallerFixture = {
		workspace,
		home,
		tempRoot,
		installRoot,
		binDir,
		requestLog,
		upgradeLog,
		intercomLog,
		tools,
		releases,
		cleanup: () => rmSync(workspace, { recursive: true, force: true }),
		run: (options = {}) => {
			const { command, env } = prepare(options);
			return spawnSyncCollect(command, {
				cwd: workspace,
				env,
				timeout: 15_000,
				...(options.piped ? { stdin: readFileSync(installerPath) } : {}),
			});
		},
		runInTty: (options = {}, keystrokes) => {
			const { command, env } = prepareTty(options, keystrokes);
			return spawnSyncCollect(command, { cwd: workspace, env, timeout: 15_000 });
		},
	};
	addRelease(fixture, "1.0.0");
	addRelease(fixture, "2.0.0");
	return fixture;
}

function output(result: ReturnType<typeof spawnSyncCollect>): string {
	return `${result.stdout.toString()}${result.stderr.toString()}`;
}

function assertSuccess(result: ReturnType<typeof spawnSyncCollect>): void {
	assert.equal(result.exitCode, 0, output(result));
}

function downloaderArgv(requestLog: string): string {
	return requestLog
		.split("\n")
		.filter((line) => line.startsWith("ARGV "))
		.join("\n");
}

// Plain mode is the contract for pipes, CI, NO_COLOR and dumb terminals: no
// escape sequences, no carriage returns, no bar, no banner.
function assertPlain(text: string): void {
	assert.doesNotMatch(text, /\u001b/u, text);
	assert.doesNotMatch(text, /\r/u, text);
	assert.doesNotMatch(text, /[■･#]{10}|█|To start:|Add that line to/u, text);
}

// script(1) hands back the terminal's `\r\n` line endings (and macOS echoes the
// ^D it sends on stdin EOF); normalise those before matching the installer's text.
function terminalText(result: ReturnType<typeof spawnSyncCollect>): string {
	return result.stdout
		.toString()
		.replaceAll("\r\n", "\n")
		.replace(/^\^D\u0008\u0008/u, "");
}

function pathExportCommand(result: ReturnType<typeof spawnSyncCollect>, binDir: string): string {
	const marker = `Add ${binDir} to PATH for this shell:\n  export PATH=`;
	const stdout = result.stdout.toString();
	const markerIndex = stdout.indexOf(marker);
	assert.ok(markerIndex >= 0, stdout);
	const commandStart = markerIndex + marker.length - "export PATH=".length;
	const terminator = ':"$PATH"\n';
	const commandEnd = stdout.indexOf(terminator, commandStart);
	assert.ok(commandEnd >= 0, stdout);
	return stdout.slice(commandStart, commandEnd + terminator.length - 1);
}

function currentVersion(fixture: InstallerFixture): string {
	return basename(realpathSync(join(fixture.installRoot, "current")));
}

function assertNoTemporaryState(fixture: InstallerFixture): void {
	assert.deepEqual(readdirSync(fixture.tempRoot), []);
	if (existsSync(join(fixture.installRoot, "versions"))) {
		assert.equal(
			readdirSync(join(fixture.installRoot, "versions")).filter(
				(name) => name.startsWith(".stage-") || name.startsWith(".backup-"),
			).length,
			0,
		);
	}
	if (existsSync(fixture.installRoot)) {
		assert.equal(readdirSync(fixture.installRoot).filter((name) => name.startsWith(".current-")).length, 0);
	}
	if (existsSync(fixture.binDir)) {
		assert.equal(readdirSync(fixture.binDir).filter((name) => name.startsWith(".atomic-")).length, 0);
	}
}

unixTest("the installer's exit trap cannot turn a late parse error into success (#6841)", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		const script = join(fixture.workspace, "broken-install.sh");
		const source = readFileSync(installerPath, "utf8");
		const anchor = "        found) RELEASE_TAG=$REQUESTED_REF ;;";
		assert.equal(source.split(anchor).length, 2);
		writeFileSync(
			script,
			source.replace(anchor, () => `        kill -KILL $$\n${anchor}`),
		);
		const result = fixture.run({
			script,
			args: [
				"--ref",
				"2.0.0",
				"--update-from",
				join(fixture.installRoot, "versions", "1.0.0", "atomic"),
				"--update-archive",
				join(fixture.workspace, "atomic-linux-x64.tar.gz"),
			],
		});
		assert.match(result.stderr.toString(), /syntax error/i);
		assert.notEqual(result.exitCode, 0, output(result));
		assert.equal(currentVersion(fixture), "1.0.0");
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

unixTest("the installer preserves a nonzero status through cleanup (#6841)", () => {
	const fixture = createFixture();
	try {
		const script = join(fixture.workspace, "failing-install.sh");
		const source = readFileSync(installerPath, "utf8");
		const anchor = "TAGS_API=$GITHUB_API/repos/$REPOSITORY/releases/tags";
		assert.equal(source.split(anchor).length, 2);
		writeFileSync(
			script,
			source.replace(anchor, () => `exit 73\n${anchor}`),
		);
		const result = fixture.run({ script });
		assert.equal(result.exitCode, 73, output(result));
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer follows the stable redirect, installs the full tar payload, and prints a PATH hint", () => {
	const fixture = createFixture();
	try {
		const result = fixture.run({ environment: { ATOMIC_FIXTURE_FAIL_API: "1" } });
		assertSuccess(result);
		assert.equal(currentVersion(fixture), "2.0.0");
		assert.ok(lstatSync(join(fixture.installRoot, "current")).isSymbolicLink());
		assert.ok(lstatSync(join(fixture.binDir, "atomic")).isSymbolicLink());
		for (const path of [
			"atomic",
			"package.json",
			"app.js",
			"native-modifiers.js",
			"native-module-path.js",
			"native-platform.js",
			"builtin/payload.txt",
			"node_modules/fixture/payload.txt",
		]) {
			assert.ok(existsSync(join(fixture.installRoot, "versions", "2.0.0", path)), path);
		}
		const installed = spawnSyncCollect([join(fixture.binDir, "atomic"), "--version"], {
			env: { PATH: fixture.tools },
		});
		assert.equal(installed.exitCode, 0, installed.stderr.toString());
		assert.equal(installed.stdout.toString().trim(), "2.0.0");

		// Piped stdout is plain mode: one line per phase, no bar, no banner, full paths.
		const stdout = result.stdout.toString();
		assertPlain(stdout);
		assert.equal(result.stderr.toString(), "");
		const archiveBytes = statSync(fixture.releases.get("2.0.0")!.assets.get("atomic-linux-x64.tar.gz")!).size;
		const megabyteTenths = Math.floor((Math.floor(archiveBytes / 1024) * 10) / 1024);
		const expectedMegabytes = `${Math.floor(megabyteTenths / 10)}.${megabyteTenths % 10}`;
		assert.equal(
			stdout,
			[
				"Installing atomic version: 2.0.0 (linux-x64)",
				`Downloading atomic-linux-x64.tar.gz (${expectedMegabytes} MB) ... done`,
				"Verified SHA256, extracted, and checked atomic --version",
				`Installed to ${join(fixture.binDir, "atomic")}`,
				`Add ${fixture.binDir} to PATH for this shell:`,
				`  export PATH='${fixture.binDir}':"$PATH"`,
				"For more information visit https://docs.bastani.ai/quickstart",
				"",
			].join("\n"),
		);
		assert.equal(pathExportCommand(result, fixture.binDir), `export PATH='${fixture.binDir}':"$PATH"`);
		const requests = readFileSync(fixture.requestLog, "utf8");
		assert.match(requests, /HEAD https:\/\/github\.com\/bastani-inc\/atomic\/releases\/latest/u);
		assert.doesNotMatch(requests, /api\.github\.com/u);
		assert.match(
			requests,
			/HEAD https:\/\/github\.com\/bastani-inc\/atomic\/releases\/download\/2\.0\.0\/atomic-linux-x64\.tar\.gz\n/u,
		);
		assert.match(
			requests,
			/GET https:\/\/github\.com\/bastani-inc\/atomic\/releases\/download\/2\.0\.0\/atomic-linux-x64\.tar\.gz\n/u,
		);
		assert.match(
			requests,
			/GET https:\/\/github\.com\/bastani-inc\/atomic\/releases\/download\/2\.0\.0\/SHA256SUMS\n/u,
		);
		assert.doesNotMatch(requests, /HEAD [^\n]*SHA256SUMS/u, "the SHA256SUMS download stays silent and direct");
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

function requestsSince(fixture: InstallerFixture, offset: number): string {
	return readFileSync(fixture.requestLog, "utf8").slice(offset);
}

function requestLogLength(fixture: InstallerFixture): number {
	return readFileSync(fixture.requestLog, "utf8").length;
}

function assertNoArtifactRequests(requests: string): void {
	assert.doesNotMatch(requests, /releases\/download|SHA256SUMS|fake-releases|\.tar\.gz/u, requests);
}

function versionDirectory(fixture: InstallerFixture, tag: string): string {
	return join(fixture.installRoot, "versions", tag);
}

function skipMessage(tag: string): string {
	return `atomic ${tag} is already installed; skipping download (use --force to reinstall)`;
}

function markVersionDirectory(fixture: InstallerFixture, tag: string): string {
	const sentinel = join(versionDirectory(fixture, tag), "sentinel.txt");
	writeFileSync(sentinel, "survives a skipped rerun only");
	return sentinel;
}

function assertSkipped(fixture: InstallerFixture, result: ReturnType<typeof spawnSyncCollect>, tag: string): void {
	assertSuccess(result);
	assertPlain(result.stdout.toString());
	assert.equal(result.stderr.toString(), "");
	assert.equal(
		result.stdout.toString().split("\n").slice(0, 3).join("\n"),
		[
			`Installing atomic version: ${tag} (linux-x64)`,
			skipMessage(tag),
			`Installed to ${join(fixture.binDir, "atomic")}`,
		].join("\n"),
	);
	assert.doesNotMatch(result.stdout.toString(), /Downloading|Verified SHA256/u);
	assertNoTemporaryState(fixture);
}

function assertReinstalled(fixture: InstallerFixture, result: ReturnType<typeof spawnSyncCollect>, tag: string): void {
	assertSuccess(result);
	assert.doesNotMatch(result.stdout.toString(), /skipping download/u);
	assert.match(result.stdout.toString(), /\nDownloading atomic-linux-x64\.tar\.gz /u);
	assert.match(result.stdout.toString(), /\nVerified SHA256, extracted, and checked atomic --version\n/u);
	assert.equal(currentVersion(fixture), tag);
	assert.ok(existsSync(join(fixture.installRoot, "current", "atomic")));
	assert.equal(
		realpathSync(join(fixture.binDir, "atomic")),
		realpathSync(join(fixture.installRoot, "current", "atomic")),
	);
	assertNoTemporaryState(fixture);
}

unixTest(
	"shell installer skips the download when the requested version is already installed, and upgrades otherwise",
	() => {
		const fixture = createFixture();
		try {
			const first = fixture.run({ args: ["--ref", "1.0.0"] });
			assertSuccess(first);
			assert.doesNotMatch(first.stdout.toString(), /Installed version|already installed/u);

			const sentinel = markVersionDirectory(fixture, "1.0.0");
			const launcherTarget = readlinkSync(join(fixture.binDir, "atomic"));
			const currentTarget = readlinkSync(join(fixture.installRoot, "current"));
			const offset = requestLogLength(fixture);

			const rerun = fixture.run({ args: ["--ref", "1.0.0"] });
			assertSkipped(fixture, rerun, "1.0.0");
			assert.equal(
				rerun.stdout.toString(),
				[
					"Installing atomic version: 1.0.0 (linux-x64)",
					skipMessage("1.0.0"),
					`Installed to ${join(fixture.binDir, "atomic")}`,
					`Add ${fixture.binDir} to PATH for this shell:`,
					`  export PATH='${fixture.binDir}':"$PATH"`,
					"For more information visit https://docs.bastani.ai/quickstart",
					"",
				].join("\n"),
			);
			assert.ok(existsSync(sentinel), "a skipped rerun must leave the installed version directory untouched");
			assert.equal(readlinkSync(join(fixture.binDir, "atomic")), launcherTarget);
			assert.equal(readlinkSync(join(fixture.installRoot, "current")), currentTarget);
			const requests = requestsSince(fixture, offset);
			assert.equal(requests, "", "a healthy pinned rerun needs no network request");
			assertNoArtifactRequests(requests);

			const upgrade = fixture.run({ args: ["--ref", "2.0.0"], environment: { SHELL: "/usr/local/bin/fish" } });
			assertSuccess(upgrade);
			assertPlain(upgrade.stdout.toString());
			assert.match(
				upgrade.stdout.toString(),
				/^Installing atomic version: 2\.0\.0 \(linux-x64\)\nInstalled version: 1\.0\.0\nDownloading /u,
			);
			assert.doesNotMatch(upgrade.stdout.toString(), /already installed/u);
			assert.equal(currentVersion(fixture), "2.0.0");
			const fishHint = `Add ${fixture.binDir} to PATH for this shell:\n  fish_add_path '${fixture.binDir}'\n`;
			assert.ok(upgrade.stdout.toString().includes(fishHint), upgrade.stdout.toString());
			assert.doesNotMatch(upgrade.stdout.toString(), /export PATH=/u);
			assertNoTemporaryState(fixture);
		} finally {
			fixture.cleanup();
		}
	},
);

unixTest("shell installer skips the download when the latest release is already installed", () => {
	for (const downloader of ["curl", "wget"] as const) {
		const fixture = createFixture();
		try {
			assertSuccess(fixture.run({ downloader }));
			assert.equal(currentVersion(fixture), "2.0.0");
			const sentinel = markVersionDirectory(fixture, "2.0.0");
			const offset = requestLogLength(fixture);

			const rerun = fixture.run({ downloader });
			assertSkipped(fixture, rerun, "2.0.0");
			assert.ok(existsSync(sentinel));
			const requests = requestsSince(fixture, offset);
			assert.match(requests, /(?:GET|HEAD) https:\/\/github\.com\/bastani-inc\/atomic\/releases\/latest\n/u);
			assertNoArtifactRequests(requests);

			assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
			const upgradeToLatest = fixture.run({ downloader });
			assertSuccess(upgradeToLatest);
			assert.match(upgradeToLatest.stdout.toString(), /\nInstalled version: 1\.0\.0\nDownloading /u);
			assert.equal(currentVersion(fixture), "2.0.0");
		} finally {
			fixture.cleanup();
		}
	}
});

unixTest("shell installer skips without touching the release base override or executing the installed binary", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		const executionMarker = join(fixture.workspace, "installed-atomic-ran");
		writeExecutable(
			join(versionDirectory(fixture, "1.0.0"), "atomic"),
			`#!/bin/sh\n: > '${executionMarker}'\nprintf '%s\\n' 1.0.0\n`,
		);
		// The probe launcher is the installed launcher now: record its hash as an install would.
		const probeLauncher = readFileSync(join(versionDirectory(fixture, "1.0.0"), "atomic"));
		writeFileSync(
			join(versionDirectory(fixture, "1.0.0"), ".atomic-launcher.sha256"),
			`${createHash("sha256").update(probeLauncher).digest("hex")}\n`,
		);
		const offset = requestLogLength(fixture);

		const rerun = fixture.run({
			args: ["--ref", "1.0.0"],
			environment: { ATOMIC_RELEASE_BASE_URL: overrideReleaseBase },
		});
		assertSkipped(fixture, rerun, "1.0.0");
		assert.equal(existsSync(executionMarker), false, "the installer must not execute the installed binary to skip");
		assertNoArtifactRequests(requestsSince(fixture, offset));
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer omits the PATH hint on a skipped rerun only when the launcher directory is on PATH", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		const withBinDirOnPath = fixture.run({ args: ["--ref", "1.0.0"], pathEntries: [fixture.binDir] });
		assertSkipped(fixture, withBinDirOnPath, "1.0.0");
		assert.doesNotMatch(withBinDirOnPath.stdout.toString(), /to PATH for this shell/u);
		assert.match(
			withBinDirOnPath.stdout.toString(),
			/\nFor more information visit https:\/\/docs\.bastani\.ai\/quickstart\n$/u,
		);
	} finally {
		fixture.cleanup();
	}
});

const requiredPayloadFiles = [
	"package.json",
	"app.js",
	"native-modifiers.js",
	"native-module-path.js",
	"native-platform.js",
] as const;
const requiredPayloadDirectories = ["builtin", "node_modules"] as const;

const brokenInstalls: readonly { label: string; break: (fixture: InstallerFixture) => void }[] = [
	{ label: "a removed launcher", break: (fixture) => rmSync(join(fixture.binDir, "atomic")) },
	{
		label: "a launcher pointing at another file",
		break: (fixture) => {
			const otherLauncher = join(fixture.workspace, "other-atomic");
			writeExecutable(otherLauncher, "#!/bin/sh\nprintf '%s\\n' 1.0.0\n");
			rmSync(join(fixture.binDir, "atomic"));
			symlinkSync(otherLauncher, join(fixture.binDir, "atomic"));
		},
	},
	{
		label: "a launcher that is a regular file",
		break: (fixture) => {
			rmSync(join(fixture.binDir, "atomic"));
			writeExecutable(join(fixture.binDir, "atomic"), "#!/bin/sh\nexit 0\n");
		},
	},
	{
		label: "a removed version directory",
		break: (fixture) => rmSync(versionDirectory(fixture, "1.0.0"), { recursive: true }),
	},
	{
		label: "a non-executable payload",
		break: (fixture) => chmodSync(join(versionDirectory(fixture, "1.0.0"), "atomic"), 0o644),
	},
	{
		label: "a missing payload binary",
		break: (fixture) => rmSync(join(versionDirectory(fixture, "1.0.0"), "atomic")),
	},
	{ label: "a removed current pointer", break: (fixture) => rmSync(join(fixture.installRoot, "current")) },
	...requiredPayloadFiles.map((name) => ({
		label: `a missing ${name}`,
		break: (fixture: InstallerFixture) => rmSync(join(versionDirectory(fixture, "1.0.0"), name)),
	})),
	...requiredPayloadDirectories.map((name) => ({
		label: `a missing ${name} directory`,
		break: (fixture: InstallerFixture) => rmSync(join(versionDirectory(fixture, "1.0.0"), name), { recursive: true }),
	})),
];

unixTest("shell installer repairs an unhealthy install of the same version instead of skipping", () => {
	for (const broken of brokenInstalls) {
		const fixture = createFixture();
		try {
			assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
			broken.break(fixture);

			const repair = fixture.run({ args: ["--ref", "1.0.0"] });
			assertReinstalled(fixture, repair, "1.0.0");
			assert.equal(
				spawnSyncCollect([join(fixture.binDir, "atomic"), "--version"])
					.stdout.toString()
					.trim(),
				"1.0.0",
				broken.label,
			);

			const settled = fixture.run({ args: ["--ref", "1.0.0"] });
			assertSkipped(fixture, settled, "1.0.0");
		} catch (error) {
			throw new Error(`${broken.label}: ${error instanceof Error ? error.message : String(error)}`, {
				cause: error,
			});
		} finally {
			fixture.cleanup();
		}
	}
});

unixTest("shell installer reinstalls when current points at a versions directory outside the install root", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		const foreignVersion = join(fixture.workspace, "foreign-install", "versions", "1.0.0");
		mkdirSync(join(fixture.workspace, "foreign-install", "versions"), { recursive: true });
		cpSync(versionDirectory(fixture, "1.0.0"), foreignVersion, { recursive: true });
		const foreignMarker = join(foreignVersion, "foreign-marker.txt");
		writeFileSync(foreignMarker, "owned by another install");
		rmSync(join(fixture.installRoot, "current"));
		symlinkSync(foreignVersion, join(fixture.installRoot, "current"));
		assert.equal(
			spawnSyncCollect([join(fixture.binDir, "atomic"), "--version"])
				.stdout.toString()
				.trim(),
			"1.0.0",
		);
		const offset = requestLogLength(fixture);

		const repair = fixture.run({ args: ["--ref", "1.0.0"] });
		assertReinstalled(fixture, repair, "1.0.0");
		assert.equal(
			realpathSync(join(fixture.installRoot, "current")),
			realpathSync(versionDirectory(fixture, "1.0.0")),
			"current must point back into the install root",
		);
		assert.ok(existsSync(foreignMarker), "repairing must leave the foreign versions directory alone");
		assert.match(requestsSince(fixture, offset), /releases\/download\/1\.0\.0\/atomic-linux-x64\.tar\.gz/u);

		assertSkipped(fixture, fixture.run({ args: ["--ref", "1.0.0"] }), "1.0.0");
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer still skips when the install root is reached through a symbolic link", () => {
	const fixture = createFixture();
	try {
		const realRoot = join(fixture.workspace, "real-install-root");
		const linkedRoot = join(fixture.workspace, "linked-install-root");
		mkdirSync(realRoot);
		symlinkSync(realRoot, linkedRoot);
		const environment = { ATOMIC_INSTALL_DIR: linkedRoot };
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"], environment }));
		assert.ok(existsSync(join(realRoot, "versions", "1.0.0", "atomic")));
		const offset = requestLogLength(fixture);

		const rerun = fixture.run({ args: ["--ref", "1.0.0"], environment });
		assertSkipped(fixture, rerun, "1.0.0");
		assertNoArtifactRequests(requestsSince(fixture, offset));
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer reinstalls a healthy install when --force or ATOMIC_FORCE_INSTALL=1 is set", () => {
	const forcing: readonly { label: string; options: RunOptions }[] = [
		{ label: "--force", options: { args: ["--ref", "1.0.0", "--force"] } },
		{ label: "--force before --ref", options: { args: ["--force", "--ref", "1.0.0"] } },
		{
			label: "ATOMIC_FORCE_INSTALL=1",
			options: { args: ["--ref", "1.0.0"], environment: { ATOMIC_FORCE_INSTALL: "1" } },
		},
	];
	for (const { label, options } of forcing) {
		const fixture = createFixture();
		try {
			assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
			const sentinel = markVersionDirectory(fixture, "1.0.0");

			const forced = fixture.run(options);
			assertReinstalled(fixture, forced, "1.0.0");
			assert.match(
				forced.stdout.toString(),
				/^Installing atomic version: 1\.0\.0 \(linux-x64\)\nVersion 1\.0\.0 already installed\nDownloading /u,
				label,
			);
			assert.equal(existsSync(sentinel), false, `${label} must replace the installed version directory`);
		} finally {
			fixture.cleanup();
		}
	}

	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ downloader: "wget" }));
		const forcedLatest = fixture.run({ downloader: "wget", environment: { ATOMIC_FORCE_INSTALL: "1" } });
		assertReinstalled(fixture, forcedLatest, "2.0.0");
		const notForced = fixture.run({ environment: { ATOMIC_FORCE_INSTALL: "0" } });
		assertSkipped(fixture, notForced, "2.0.0");
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer documents --force and ATOMIC_FORCE_INSTALL in --help", () => {
	const fixture = createFixture();
	try {
		const help = fixture.run({ args: ["--help"] });
		assertSuccess(help);
		assert.match(
			help.stdout.toString(),
			/install\.sh \[--ref <tag> \| --ref=<tag> \| -r <tag>\] \[--force\] \[--help\]/u,
		);
		assert.match(help.stdout.toString(), /^ {2}--force +Reinstall even when .*already installed.*\.$/mu);
		assert.match(help.stdout.toString(), /^ {2}ATOMIC_FORCE_INSTALL\s+Set to 1 to behave like --force\./mu);
		assert.equal(readFileSync(fixture.requestLog, "utf8"), "");
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer stays plain on a terminal when NO_COLOR, CI, or a dumb TERM asks for it", () => {
	// These run without a terminal, so they prove the plain-mode knobs never add
	// escapes on top of the non-TTY default and keep the human-readable lines.
	for (const environment of [{ NO_COLOR: "" }, { NO_COLOR: "1" }, { CI: "true" }, { TERM: "dumb" }]) {
		const fixture = createFixture();
		try {
			const result = fixture.run({ args: ["--ref", "1.0.0"], environment });
			assertSuccess(result);
			assertPlain(result.stdout.toString());
			assert.match(result.stdout.toString(), /^Installing atomic version: 1\.0\.0 \(linux-x64\)\n/u);
			assert.match(
				result.stdout.toString(),
				/\nDownloading atomic-linux-x64\.tar\.gz \([0-9]+\.[0-9] MB\) \.\.\. done\n/u,
			);
			assert.match(result.stdout.toString(), /\nInstalled to [^\n]+\/atomic\n/u);
		} finally {
			fixture.cleanup();
		}
	}
});

unixTest("shell installer keeps plain-mode errors on stderr with the error prefix", () => {
	const fixture = createFixture();
	try {
		const result = fixture.run({
			args: ["--ref", "2.0.0"],
			environment: { ATOMIC_FIXTURE_FAIL_FILE: "atomic-linux-x64.tar.gz" },
		});
		assert.equal(result.exitCode, 1);
		assertPlain(output(result));
		assert.equal(result.stderr.toString(), "error: failed to download release asset: atomic-linux-x64.tar.gz\n");
		assert.match(result.stdout.toString(), /\nDownloading atomic-linux-x64\.tar\.gz \.\.\. \n$/u);
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

const bannerFirstLine = "  ██████▙                  ▟██████";
const accentEscape = "\u001b[38;5;214m";

ttyTest("shell installer draws the progress bar, banner, and start block on a UTF-8 terminal", () => {
	const fixture = createFixture();
	try {
		// Keep the install under HOME so the terminal lines can collapse it to ~.
		const installRoot = join(fixture.home, ".local", "share", "atomic");
		const binDir = join(fixture.home, ".local", "bin");
		const result = fixture.runInTty({
			args: ["--ref", "1.0.0"],
			environment: { ATOMIC_INSTALL_DIR: installRoot, ATOMIC_BIN_DIR: binDir },
		});
		assert.equal(result.exitCode, 0, output(result));
		const text = terminalText(result);
		assert.ok(text.includes(accentEscape), text);
		assert.ok(text.includes("\u001b[?25l") && text.includes("\u001b[?25h"), text);
		assert.match(text, /■{50}\u001b\[0m 100% {2}[0-9]+\.[0-9] \/ [0-9]+\.[0-9] MB\n\u001b\[\?25h/u);
		assert.doesNotMatch(text, /[#-]{50}/u);
		const rendered = text.replaceAll(/[^\n]*\r/gu, "").replaceAll(/\u001b\[[0-9;?]*[A-Za-z]/gu, "");
		assert.match(rendered, /^Installing atomic version: 1\.0\.0 \(linux-x64\)\n/u);
		assert.ok(rendered.includes("\nVerified SHA256, extracted, and checked atomic --version\n"), rendered);
		assert.ok(rendered.includes("\nInstalled to ~/.local/bin/atomic\n\n"), rendered);
		assert.ok(rendered.includes(`\n${bannerFirstLine}\n`), rendered);
		assert.ok(rendered.includes("            ████████████\n"), rendered);
		assert.ok(
			rendered.includes("\nTo start:\n\ncd <project>  # Open directory\natomic        # Run command\n\n"),
			rendered,
		);
		assert.ok(
			rendered.includes(
				`Add ~/.local/bin to PATH for this shell:\n  export PATH='${binDir}':"$PATH"\nAdd that line to ~/.zshrc to make it permanent.\n\nFor more information visit https://docs.bastani.ai/quickstart\n`,
			),
			rendered,
		);
		assert.equal(currentVersion({ ...fixture, installRoot }), "1.0.0");
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

ttyTest("shell installer honours NO_COLOR on a terminal with plain output", () => {
	const fixture = createFixture();
	try {
		const result = fixture.runInTty({ args: ["--ref", "1.0.0"], environment: { NO_COLOR: "1" } });
		assert.equal(result.exitCode, 0, output(result));
		const text = terminalText(result);
		assertPlain(text);
		assert.ok(
			text.includes(
				`Installing atomic version: 1.0.0 (linux-x64)\nDownloading atomic-linux-x64.tar.gz (${text.match(/\(([0-9]+\.[0-9]) MB\)/u)?.[1]} MB) ... done\nVerified SHA256, extracted, and checked atomic --version\nInstalled to ${join(fixture.binDir, "atomic")}\n`,
			),
			text,
		);
		assert.doesNotMatch(text, /100%|■|･/u);
	} finally {
		fixture.cleanup();
	}
});

ttyTest("shell installer falls back to ASCII bar glyphs and skips the banner outside UTF-8 locales", () => {
	const fixture = createFixture();
	try {
		const result = fixture.runInTty({
			args: ["--ref", "1.0.0"],
			environment: { LANG: "C", SHELL: "/bin/bash" },
		});
		assert.equal(result.exitCode, 0, output(result));
		const text = terminalText(result);
		assert.ok(text.includes(accentEscape), text);
		assert.match(text, /#{50}\u001b\[0m 100% {2}/u);
		assert.doesNotMatch(text, /■|･|█/u);
		assert.ok(text.includes("\nTo start:\n"), text);
		assert.ok(text.includes("Add that line to ~/.bashrc to make it permanent."), text);
	} finally {
		fixture.cleanup();
	}
});

ttyTest("shell installer falls back to a spinner when the release size is unknown", () => {
	const fixture = createFixture();
	try {
		// HEAD requests fail exactly like a server that refuses them; the GET still works.
		const runTools = join(fixture.workspace, "tools-no-head");
		mkdirSync(runTools);
		writeExecutable(
			join(runTools, "curl"),
			`#!/bin/sh\nfor argument in "$@"; do case $argument in -*I*) exit 22 ;; esac; done\nexec "${join(fixture.tools, "curl")}" "$@"\n`,
		);
		const result = fixture.runInTty({ args: ["--ref", "1.0.0"], pathEntries: [runTools] });
		assert.equal(result.exitCode, 0, output(result));
		const text = terminalText(result);
		assert.match(
			text,
			/\r\u001b\[38;5;214m[|/\\-]\u001b\[0m \u001b\[0;2mDownloading\u001b\[0m atomic-linux-x64\.tar\.gz {2}[0-9]+\.[0-9] MB/u,
		);
		assert.match(text, /\r\u001b\[0;2mDownloaded\u001b\[0m atomic-linux-x64\.tar\.gz [0-9]+\.[0-9] MB\n/u);
		assert.doesNotMatch(text, /%/u);
		assert.ok(text.includes(`${accentEscape}${bannerFirstLine}\n`), text);
		assert.equal(currentVersion(fixture), "1.0.0");
	} finally {
		fixture.cleanup();
	}
});

// TERM delivery is asynchronous, so a killed downloader may still be reaped a
// moment after the installer has exited; poll instead of checking once.
function processGone(pid: number, timeoutMs: number): boolean {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			process.kill(pid, 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
			throw error;
		}
		if (Date.now() >= deadline) return false;
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
	}
}

ttyTest("Ctrl-C during the download kills the background downloader, restores the cursor, and rolls back", () => {
	const fixture = createFixture();
	let downloaderPid = 0;
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		const stallPidPath = join(fixture.workspace, "stall.pid");
		const result = fixture.runInTty(
			{
				args: ["--ref", "2.0.0"],
				environment: {
					ATOMIC_FIXTURE_STALL_FILE: "atomic-linux-x64.tar.gz",
					ATOMIC_FIXTURE_STALL_PID: stallPidPath,
				},
			},
			{ afterFile: stallPidPath, keys: "\u0003" },
		);
		const text = output(result);
		assert.ok(existsSync(stallPidPath), "the fixture download never started");
		downloaderPid = Number(readFileSync(stallPidPath, "utf8").trim());
		assert.ok(Number.isInteger(downloaderPid) && downloaderPid > 0, text);
		assert.notEqual(result.exitCode, 0, text);
		assert.ok(text.includes("\u001b[?25l"), text);
		const hide = text.lastIndexOf("\u001b[?25l");
		const show = text.lastIndexOf("\u001b[?25h");
		assert.ok(show > hide, `the cursor was not restored after Ctrl-C: ${text}`);
		// The fixture curl/wget itself must die, not just the shell that spawned it.
		assert.ok(
			processGone(downloaderPid, 3_000),
			`the background downloader (pid ${downloaderPid}) outlived the installer`,
		);
		assert.doesNotMatch(text, /Verified SHA256|Installed to/u, text);
		assert.equal(currentVersion(fixture), "1.0.0");
		assert.ok(!existsSync(join(fixture.installRoot, "versions", "2.0.0")));
		assertNoTemporaryState(fixture);
	} finally {
		if (downloaderPid > 0) {
			try {
				process.kill(downloaderPid, "SIGKILL");
			} catch {
				// already gone
			}
		}
		fixture.cleanup();
	}
});

unixTest("ATOMIC_RELEASE_BASE_URL redirects only the asset and checksum downloads and keeps verification", () => {
	const fixture = createFixture();
	try {
		const base = `${overrideReleaseBase}/1.0.0`;
		const result = fixture.run({ args: ["--ref", "1.0.0"], environment: { ATOMIC_RELEASE_BASE_URL: base } });
		assertSuccess(result);
		assert.equal(currentVersion(fixture), "1.0.0");
		const requests = readFileSync(fixture.requestLog, "utf8");
		assert.match(
			requests,
			/HEAD https:\/\/github\.com\/bastani-inc\/atomic\/releases\/download\/1\.0\.0\/SHA256SUMS\n/u,
		);
		assert.match(
			requests,
			new RegExp(`HEAD ${overrideReleaseBaseQuoted}\\/1\\.0\\.0\\/atomic-linux-x64\\.tar\\.gz\n`, "u"),
		);
		assert.match(
			requests,
			new RegExp(`GET ${overrideReleaseBaseQuoted}\\/1\\.0\\.0\\/atomic-linux-x64\\.tar\\.gz\n`, "u"),
		);
		assert.match(requests, new RegExp(`GET ${overrideReleaseBaseQuoted}\\/1\\.0\\.0\\/SHA256SUMS\n`, "u"));
		assert.doesNotMatch(requests, /GET [^\n]*releases\/download\//u);

		// The override never weakens verification: a bad checksum still refuses the archive.
		const release = fixture.releases.get("2.0.0") as FixtureRelease;
		release.checksums = `${"0".repeat(64)}  atomic-linux-x64.tar.gz\n`;
		const rejected = fixture.run({
			args: ["--ref", "2.0.0"],
			environment: { ATOMIC_RELEASE_BASE_URL: `${overrideReleaseBase}/2.0.0` },
		});
		assert.notEqual(rejected.exitCode, 0);
		assert.match(output(rejected), /checksum verification failed for atomic-linux-x64\.tar\.gz/u);
		assert.equal(currentVersion(fixture), "1.0.0");
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer supports curl and wget fallback, API fallback, every ref form, and token precedence", () => {
	for (const downloader of ["curl", "wget"] as const) {
		const fixture = createFixture();
		try {
			const result = fixture.run({
				downloader,
				environment: { ATOMIC_FIXTURE_REDIRECT_FAIL: "1", GITHUB_TOKEN: "github-token", GH_TOKEN: "gh-token" },
			});
			assertSuccess(result);
			const requestLog = readFileSync(fixture.requestLog, "utf8");
			assert.match(requestLog, /GET https:\/\/api\.github\.com\/repos\/bastani-inc\/atomic\/releases\/latest/u);
			assert.equal((requestLog.match(/HEADER Authorization: Bearer github-token/gu) ?? []).length, 1);
			assert.doesNotMatch(downloaderArgv(requestLog), /github-token|gh-token/u);
			assert.match(requestLog, /AUTH_MODE 600/u);
			assert.doesNotMatch(output(result), /github-token|gh-token/u);
			const authorizationIndex = requestLog.indexOf("HEADER Authorization: Bearer github-token");
			const apiIndex = requestLog.indexOf("GET https://api.github.com/");
			const assetIndex = requestLog.indexOf("/releases/download/");
			assert.ok(authorizationIndex >= 0 && authorizationIndex < apiIndex && apiIndex < assetIndex, requestLog);
		} finally {
			fixture.cleanup();
		}
	}

	for (const args of [["--ref", "1.0.0"], ["--ref=1.0.0"], ["-r", "1.0.0"]]) {
		const fixture = createFixture();
		try {
			assertSuccess(
				fixture.run({
					args,
					environment: { ATOMIC_VERSION: "2.0.0", GH_TOKEN: "gh-token", ATOMIC_FIXTURE_WEB_FAIL: "1" },
				}),
			);
			assert.equal(currentVersion(fixture), "1.0.0");
			const requests = readFileSync(fixture.requestLog, "utf8");
			assert.match(requests, /releases\/tags\/1\.0\.0/u);
			assert.doesNotMatch(requests, /releases\/tags\/2\.0\.0/u);
			assert.match(requests, /HEADER Authorization: Bearer gh-token/u);
		} finally {
			fixture.cleanup();
		}
	}

	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ environment: { ATOMIC_VERSION: "1.0.0" } }));
		assert.equal(currentVersion(fixture), "1.0.0");
	} finally {
		fixture.cleanup();
	}

	const prereleaseFixture = createFixture();
	try {
		addRelease(prereleaseFixture, "1.0.0-alpha.1");
		assertSuccess(prereleaseFixture.run({ args: ["--ref", "1.0.0-alpha.1"] }));
		assert.equal(currentVersion(prereleaseFixture), "1.0.0-alpha.1");
	} finally {
		prereleaseFixture.cleanup();
	}
});
unixTest("shell installer keeps BusyBox wget usable without exposing authenticated API tokens", () => {
	const redirectFixture = createFixture();
	try {
		const result = redirectFixture.run({
			downloader: "wget",
			wgetKind: "busybox",
			environment: { GITHUB_TOKEN: "redirect-token" },
		});
		assertSuccess(result);
		const requests = readFileSync(redirectFixture.requestLog, "utf8");
		assert.doesNotMatch(requests, /api\.github\.com|Authorization|ARGV --version/u);
		assert.doesNotMatch(downloaderArgv(requests), /redirect-token/u);
		assert.doesNotMatch(output(result), /redirect-token/u);
	} finally {
		redirectFixture.cleanup();
	}

	const unauthenticatedFixture = createFixture();
	try {
		const result = unauthenticatedFixture.run({
			downloader: "wget",
			wgetKind: "busybox",
			environment: { ATOMIC_FIXTURE_REDIRECT_FAIL: "1" },
		});
		assertSuccess(result);
		assert.match(readFileSync(unauthenticatedFixture.requestLog, "utf8"), /api\.github\.com/u);
	} finally {
		unauthenticatedFixture.cleanup();
	}

	const protectedFixture = createFixture();
	try {
		const result = protectedFixture.run({
			downloader: "wget",
			wgetKind: "busybox",
			environment: { ATOMIC_FIXTURE_REDIRECT_FAIL: "1", GITHUB_TOKEN: "protected-token" },
		});
		assert.notEqual(result.exitCode, 0);
		assert.match(output(result), /authenticated GitHub API requests require curl or GNU Wget/u);
		assert.doesNotMatch(output(result), /protected-token/u);
		const requests = readFileSync(protectedFixture.requestLog, "utf8");
		assert.doesNotMatch(requests, /api\.github\.com|Authorization/u);
		assert.doesNotMatch(downloaderArgv(requests), /protected-token/u);
		assertNoTemporaryState(protectedFixture);
	} finally {
		protectedFixture.cleanup();
	}
});

unixTest("shell installer resolves relative install and bin roots against one physical working directory", () => {
	const fixture = createFixture();
	try {
		const relativeBin = "relative bin";
		const absoluteBin = join(realpathSync(fixture.workspace), relativeBin);
		const result = fixture.run({
			args: ["--ref", "1.0.0"],
			environment: { ATOMIC_INSTALL_DIR: "install root", ATOMIC_BIN_DIR: relativeBin },
		});
		assertSuccess(result);
		assert.equal(currentVersion(fixture), "1.0.0");
		const binTarget = readlinkSync(join(absoluteBin, "atomic"));
		assert.ok(binTarget.startsWith("/"), `bin target is not absolute: ${binTarget}`);
		assert.equal(
			realpathSync(join(absoluteBin, "atomic")),
			realpathSync(join(fixture.installRoot, "current", "atomic")),
		);
		assert.equal(pathExportCommand(result, absoluteBin), `export PATH='${absoluteBin}':"$PATH"`);

		const otherDirectory = join(fixture.workspace, "other working directory");
		mkdirSync(otherDirectory);
		const installed = spawnSyncCollect(["/bin/sh", "-c", "command -v atomic && atomic --version"], {
			cwd: otherDirectory,
			env: { PATH: `${absoluteBin}${delimiter}${fixture.tools}` },
		});
		assert.equal(installed.exitCode, 0, installed.stderr.toString());
		assert.equal(installed.stdout.toString().trim(), `${join(absoluteBin, "atomic")}\n1.0.0`);
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer compares metacharacters in PATH entries literally", () => {
	const fixture = createFixture();
	try {
		const relativeBin = "literal[7]*? bin";
		const absoluteBin = join(realpathSync(fixture.workspace), relativeBin);
		const nearMatch = join(realpathSync(fixture.workspace), "literal7-many-q bin");
		const first = fixture.run({
			args: ["--ref", "1.0.0"],
			pathEntries: [nearMatch],
			environment: { ATOMIC_BIN_DIR: relativeBin },
		});
		assertSuccess(first);
		assert.equal(pathExportCommand(first, absoluteBin), `export PATH='${absoluteBin}':"$PATH"`);

		const second = fixture.run({
			args: ["--ref", "1.0.0"],
			pathEntries: [absoluteBin],
			environment: { ATOMIC_BIN_DIR: relativeBin },
		});
		assertSuccess(second);
		assert.doesNotMatch(second.stdout.toString(), /to PATH for this shell|export PATH=/u);

		const otherDirectory = join(fixture.workspace, "path literal other cwd");
		mkdirSync(otherDirectory);
		const installed = spawnSyncCollect(["/bin/sh", "-c", "command -v atomic && atomic --version"], {
			cwd: otherDirectory,
			env: { PATH: `${absoluteBin}${delimiter}${fixture.tools}` },
		});
		assert.equal(installed.exitCode, 0, installed.stderr.toString());
		assert.equal(installed.stdout.toString().trim(), `${join(absoluteBin, "atomic")}\n1.0.0`);
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer emits executable PATH guidance for every shell-significant path character", () => {
	const fixture = createFixture();
	try {
		const relativeBin = "quoted $HOME `printf unsafe` 'single' \"double\" \\backslash\nline\n";
		const absoluteBin = join(realpathSync(fixture.workspace), relativeBin);
		const result = fixture.run({
			args: ["--ref", "1.0.0"],
			environment: { ATOMIC_BIN_DIR: relativeBin },
		});
		assertSuccess(result);
		const exportCommand = pathExportCommand(result, absoluteBin);
		assert.match(exportCommand, /^export PATH='/u);
		assert.match(exportCommand, /'\\''/u);

		const executed = spawnSyncCollect(
			["/bin/sh", "-c", `${exportCommand}\ncommand -v atomic >/dev/null && atomic --version`],
			{ cwd: fixture.workspace, env: { PATH: fixture.tools } },
		);
		assert.equal(executed.exitCode, 0, executed.stderr.toString());
		assert.equal(executed.stdout.toString().trim(), "1.0.0");
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer never treats adjacent PATH entries as one colon-containing bin directory", () => {
	const fixture = createFixture();
	try {
		const relativeBin = "colon:left:right";
		const absoluteBin = join(realpathSync(fixture.workspace), relativeBin);
		const result = fixture.run({
			args: ["--ref", "1.0.0"],
			pathEntries: absoluteBin.split(":"),
			environment: { ATOMIC_BIN_DIR: relativeBin },
		});
		assertSuccess(result);
		const stdout = result.stdout.toString();
		assert.match(stdout, /contains ':' and cannot be represented as one POSIX PATH entry/u);
		assert.match(stdout, /Choose a colon-free ATOMIC_BIN_DIR/u);
		assert.doesNotMatch(stdout, /to PATH for this shell|export PATH=/u);

		const marker = "Run Atomic directly: ";
		const directStart = stdout.indexOf(marker);
		assert.ok(directStart >= 0, stdout);
		const directEnd = stdout.indexOf("\n", directStart);
		const directCommand = stdout.slice(directStart + marker.length, directEnd);
		const executed = spawnSyncCollect(["/bin/sh", "-c", `${directCommand} --version`], {
			env: { PATH: fixture.tools },
		});
		assert.equal(executed.exitCode, 0, executed.stderr.toString());
		assert.equal(executed.stdout.toString().trim(), "1.0.0");
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer accepts only Atomic stable and alpha release tag grammar", () => {
	for (const tag of ["v1.0.0", "1.0", "1.02.3", "1.0.0-alpha.0", "1.0.0-beta.1", "release/1.0.0"]) {
		const fixture = createFixture();
		try {
			const result = fixture.run({ args: ["--ref", tag] });
			assert.notEqual(result.exitCode, 0, `${tag} unexpectedly passed`);
			assert.match(output(result), /expected MAJOR\.MINOR\.PATCH or MAJOR\.MINOR\.PATCH-alpha\.REVISION/u);
			assert.equal(readFileSync(fixture.requestLog, "utf8"), "");
			assertNoTemporaryState(fixture);
		} finally {
			fixture.cleanup();
		}
	}
});

unixTest("shell installer installs an exact tag through github.com while the GitHub API is rate limited", () => {
	for (const downloader of ["curl", "wget"] as const) {
		for (const tokenEnvironment of [{}, { GITHUB_TOKEN: "github-token" }]) {
			const fixture = createFixture();
			try {
				const result = fixture.run({
					downloader,
					environment: { ATOMIC_VERSION: "1.0.0", ATOMIC_FIXTURE_API_STATUS: "403", ...tokenEnvironment },
				});
				assertSuccess(result);
				assert.equal(currentVersion(fixture), "1.0.0");
				const requests = readFileSync(fixture.requestLog, "utf8");
				assert.match(
					requests,
					/HEAD https:\/\/github\.com\/bastani-inc\/atomic\/releases\/download\/1\.0\.0\/SHA256SUMS\n/u,
				);
				assert.doesNotMatch(requests, /api\.github\.com|Authorization|AUTH_MODE/u);
				assert.match(requests, /releases\/download\/1\.0\.0\/SHA256SUMS/u);
				assertNoTemporaryState(fixture);
			} finally {
				fixture.cleanup();
			}
		}
	}
});

/**
 * A local HTTP server standing in for github.com (`/web`) and api.github.com (`/api`), so the real curl and wget
 * binaries parse real responses. The release probe gets 503, so a pinned tag uses the API. Its `Server` header contains `HTTP/`, which a status parser must not mistake for a
 * status line. `apiMode` "limited" answers the API with GitHub's rate-limit response.
 */
const fakeGithubServer = String.raw`
import { appendFileSync, createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
const [releasesRoot, apiMode, requestLog] = process.argv.slice(2);
const probed = new Set();
const server = createServer((request, response) => {
	const url = new URL(request.url, "http://localhost");
	appendFileSync(requestLog, request.method + " " + url.pathname + "\n");
	// The file storage a release download redirects to, stalled: it never answers.
	if (url.pathname.startsWith("/stall/")) return;
	const send = (status, headers, body = "") => {
		response.writeHead(status, { Server: "BaseHTTP/0.6 Python/3.12", ...headers });
		response.end(request.method === "HEAD" ? "" : body);
	};
	let match = url.pathname.match(/^\/api\/repos\/bastani-inc\/atomic\/releases\/tags\/([^/]+)$/);
	if (match) {
		if (apiMode === "limited")
			return send(403, { "Content-Type": "application/json", "X-RateLimit-Remaining": "0" }, JSON.stringify({ message: "API rate limit exceeded for 203.0.113.7." }));
		return send(200, { "Content-Type": "application/json", "X-RateLimit-Remaining": "59" }, JSON.stringify({ tag_name: decodeURIComponent(match[1]) }));
	}
	if (url.pathname === "/web/bastani-inc/atomic/releases/latest") return send(302, { Location: "/web/bastani-inc/atomic/releases/tag/2.0.0" });
	// The release page is unavailable, so a pinned tag falls back to the API this server answers.
	if (/^\/web\/bastani-inc\/atomic\/releases\/tag\/[^/]+$/.test(url.pathname)) return send(503, {}, "Unavailable");
	match = url.pathname.match(/^\/web\/bastani-inc\/atomic\/releases\/download\/([^/]+)\/([^/]+)$/);
	if (match) {
		// The release probe, the first SHA256SUMS request (BusyBox wget's --spider sends a GET), gets no clear
		// answer, so a pinned tag uses the API this server answers.
		if (match[2] === "SHA256SUMS" && !probed.has(match[1])) {
			probed.add(match[1]);
			// "redirect" answers the probe as github.com does, with a 302 to the (stalled) file storage.
			if (apiMode === "redirect") return send(302, { Location: "/stall/" + match[1] + "/SHA256SUMS" });
			return send(503, {}, "Unavailable");
		}
		const path = join(releasesRoot, match[1], match[2]);
		if (!existsSync(path)) return send(404, {}, "Not Found");
		response.writeHead(200, { Server: "BaseHTTP/0.6 Python/3.12", "Content-Length": statSync(path).size });
		if (request.method === "HEAD") return response.end();
		return createReadStream(path).pipe(response);
	}
	send(404, {}, "Not Found");
});
server.listen(0, "127.0.0.1", () => process.stdout.write(server.address().port + "\n"));
`;

async function withFakeGithub<T>(
	releasesRoot: string,
	apiMode: "ok" | "limited" | "redirect",
	use: (origin: string, requests: () => string[]) => T,
): Promise<T> {
	const directory = mkdtempSync(join(tmpdir(), "atomic-fake-github-"));
	const script = join(directory, "server.mjs");
	const requestLog = join(directory, "requests.log");
	writeFileSync(script, fakeGithubServer);
	writeFileSync(requestLog, "");
	const child = spawn(process.execPath, [script, releasesRoot, apiMode, requestLog], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	try {
		const port = await new Promise<string>((resolve, reject) => {
			let buffered = "";
			child.stdout.on("data", (chunk: Buffer) => {
				buffered += chunk.toString();
				if (buffered.includes("\n")) resolve(buffered.trim());
			});
			child.once("exit", (code) => reject(new Error(`fake GitHub server exited with ${code}`)));
		});
		return use(`http://127.0.0.1:${port}`, () => readFileSync(requestLog, "utf8").split("\n").filter(Boolean));
	} finally {
		child.kill();
		rmSync(directory, { recursive: true, force: true });
	}
}

/** A downloader that runs the real binary with GitHub's addresses pointed at the local server. */
function realDownloaderWrapper(binary: readonly string[], origin: string): string {
	return [
		"#!/bin/sh",
		'for argument in "$@"; do',
		"    shift",
		"    case $argument in",
		`        https://api.github.com/*) argument=${origin}/api/${shellExpansion("argument#https://api.github.com/")} ;;`,
		`        https://github.com/*) argument=${origin}/web/${shellExpansion("argument#https://github.com/")} ;;`,
		"    esac",
		'    set -- "$@" "$argument"',
		"done",
		`exec ${binary.map(shellQuote).join(" ")} "$@"`,
	].join("\n");
}

const realDownloaders = [
	{ name: "curl", downloader: "curl" as const, binary: ["curl"] },
	{ name: "GNU Wget", downloader: "wget" as const, binary: ["wget"] },
	{ name: "BusyBox wget", downloader: "wget" as const, binary: ["busybox", "wget"] },
].flatMap((entry) => {
	try {
		const executable = resolveExecutable(entry.binary[0] ?? "");
		if (entry.name === "GNU Wget" && !/GNU Wget/u.test(spawnSyncCollect([executable, "--version"]).stdout.toString()))
			return [];
		if (entry.name === "BusyBox wget") {
			const help = spawnSyncCollect([executable, "wget", "--help"]);
			if (!/Usage: wget/u.test(help.stdout.toString() + help.stderr.toString())) return [];
		}
		return [{ ...entry, binary: [executable, ...entry.binary.slice(1)] }];
	} catch {
		return [];
	}
});

/** A stalled file storage would hold a probe that follows the release download's redirect for this long. */
const RELEASE_PROBE_DECISION_BOUND_MS = 15_000;

for (const { name, downloader, binary } of realDownloaders.filter((entry) => entry.downloader === "wget")) {
	unixTest(`shell installer decides the release probe from github.com's own answer with real ${name}`, async () => {
		const fixture = createFixture();
		try {
			await withFakeGithub(join(fixture.workspace, "releases"), "redirect", (origin, requests) => {
				const realBin = join(fixture.workspace, "real-redirect");
				mkdirSync(realBin);
				writeExecutable(join(realBin, downloader), realDownloaderWrapper(binary, origin));
				const started = Date.now();
				const result = fixture.run({
					downloader,
					pathEntries: [realBin],
					args: ["--ref", "1.0.0"],
					environment: {
						http_proxy: undefined,
						https_proxy: undefined,
						HTTP_PROXY: undefined,
						HTTPS_PROXY: undefined,
						no_proxy: "*",
					},
				});
				assertSuccess(result);
				assert.ok(
					Date.now() - started < RELEASE_PROBE_DECISION_BOUND_MS,
					"the probe waited on the stalled storage",
				);
				assert.equal(currentVersion(fixture), "1.0.0");
				const seen = requests();
				assert.equal(
					seen.filter((line) => /\/releases\/download\/1\.0\.0\/SHA256SUMS$/u.test(line)).length,
					2,
					seen.join("\n"),
				);
				assert.equal(
					seen.filter((line) => line.includes("/api/")).length,
					0,
					"a 302 from github.com still asked the API",
				);
			});
		} finally {
			fixture.cleanup();
		}
	});
}

for (const { name, downloader, binary } of realDownloaders) {
	unixTest(`shell installer reads real ${name} responses from the GitHub API fallback`, async () => {
		for (const apiMode of ["ok", "limited"] as const) {
			const fixture = createFixture();
			try {
				await withFakeGithub(join(fixture.workspace, "releases"), apiMode, (origin) => {
					const realBin = join(fixture.workspace, `real-${apiMode}`);
					mkdirSync(realBin);
					writeExecutable(join(realBin, downloader), realDownloaderWrapper(binary, origin));
					const result = fixture.run({
						downloader,
						pathEntries: [realBin],
						args: ["--ref", "1.0.0"],
						environment: {
							http_proxy: undefined,
							https_proxy: undefined,
							HTTP_PROXY: undefined,
							HTTPS_PROXY: undefined,
							no_proxy: "*",
						},
					});
					if (apiMode === "ok") {
						assertSuccess(result);
						assert.equal(currentVersion(fixture), "1.0.0");
					} else {
						assert.notEqual(result.exitCode, 0);
						// BusyBox wget keeps neither the body nor the headers of a 403, so it gets the hedged wording.
						assert.match(
							output(result),
							/GitHub's API rate limit was reached for this network|usually its API rate limit for this network/u,
						);
						assert.match(output(result), /GITHUB_TOKEN=\$\(gh auth token\)/u);
					}
				});
			} finally {
				fixture.cleanup();
			}
		}
	});
}

unixTest("shell installer reports a missing exact tag as not found without asking the API", () => {
	for (const downloader of ["curl", "wget"] as const) {
		const fixture = createFixture();
		try {
			const result = fixture.run({ downloader, args: ["--ref", "9.9.9"] });
			assert.notEqual(result.exitCode, 0);
			assert.match(output(result), /release 9\.9\.9 not found/u);
			const requests = readFileSync(fixture.requestLog, "utf8");
			assert.doesNotMatch(requests, /api\.github\.com|GET [^\n]*releases\/download\//u);
			assert.ok(!existsSync(fixture.installRoot));
			assertNoTemporaryState(fixture);
		} finally {
			fixture.cleanup();
		}
	}
});

unixTest("shell installer explains a GitHub API rate limit and names GITHUB_TOKEN", () => {
	for (const downloader of ["curl", "wget"] as const) {
		for (const environment of [
			{ ATOMIC_FIXTURE_REDIRECT_FAIL: "1" },
			{ ATOMIC_VERSION: "1.0.0", ATOMIC_FIXTURE_WEB_FAIL: "1" },
		]) {
			const fixture = createFixture();
			try {
				const result = fixture.run({
					downloader,
					environment: { ...environment, ATOMIC_FIXTURE_API_STATUS: "403" },
				});
				assert.notEqual(result.exitCode, 0);
				const text = output(result);
				assert.match(text, /GitHub's API rate limit was reached for this network/u);
				assert.match(text, /GITHUB_TOKEN=\$\(gh auth token\)/u);
				assertNoTemporaryState(fixture);
			} finally {
				fixture.cleanup();
			}

			const tokenFixture = createFixture();
			try {
				const result = tokenFixture.run({
					downloader,
					environment: { ...environment, ATOMIC_FIXTURE_API_STATUS: "403", GH_TOKEN: "gh-secret-token" },
				});
				assert.notEqual(result.exitCode, 0);
				const text = output(result);
				assert.match(text, /GitHub's API rate limit was reached for this token/u);
				assert.doesNotMatch(text, /gh-secret-token/u);
				assert.doesNotMatch(downloaderArgv(readFileSync(tokenFixture.requestLog, "utf8")), /gh-secret-token/u);
				assertNoTemporaryState(tokenFixture);
			} finally {
				tokenFixture.cleanup();
			}
		}
	}

	const missing = createFixture();
	try {
		const result = missing.run({
			args: ["--ref", "1.0.0"],
			environment: { ATOMIC_FIXTURE_WEB_FAIL: "1", ATOMIC_FIXTURE_API_STATUS: "404" },
		});
		assert.notEqual(result.exitCode, 0);
		assert.match(output(result), /release 1\.0\.0 not found/u);
	} finally {
		missing.cleanup();
	}
});

unixTest("shell installer gives GITHUB_TOKEN advice for a BusyBox wget 403 that carries no rate-limit details", () => {
	const fixture = createFixture();
	try {
		const result = fixture.run({
			downloader: "wget",
			wgetKind: "busybox",
			environment: { ATOMIC_FIXTURE_REDIRECT_FAIL: "1", ATOMIC_FIXTURE_API_STATUS: "403" },
		});
		assert.notEqual(result.exitCode, 0);
		assert.match(
			output(result),
			/GitHub refused the API request \(HTTP 403\), usually its API rate limit for this network/u,
		);
		assert.match(output(result), /GITHUB_TOKEN=\$\(gh auth token\)/u);
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer skips a healthy pinned install with no request while GitHub is unavailable", () => {
	for (const downloader of ["curl", "wget"] as const) {
		const fixture = createFixture();
		try {
			assertSuccess(fixture.run({ downloader, args: ["--ref", "1.0.0"] }));
			const offset = requestLogLength(fixture);
			const rerun = fixture.run({
				downloader,
				environment: { ATOMIC_VERSION: "1.0.0", ATOMIC_FIXTURE_WEB_FAIL: "1", ATOMIC_FIXTURE_API_STATUS: "403" },
			});
			assertSkipped(fixture, rerun, "1.0.0");
			assert.equal(requestsSince(fixture, offset), "");

			const forced = fixture.run({
				downloader,
				args: ["--force"],
				environment: { ATOMIC_VERSION: "1.0.0", ATOMIC_FIXTURE_WEB_FAIL: "1", ATOMIC_FIXTURE_API_STATUS: "403" },
			});
			assert.notEqual(forced.exitCode, 0, "--force must still resolve the release");
		} finally {
			fixture.cleanup();
		}
	}
});

unixTest("shell installer decodes no tag that would lose a percent-encoded newline", () => {
	const source = readFileSync(installerPath, "utf8");
	const definition = (name: string) => {
		const start = source.indexOf(`\n${name}() {`);
		assert.ok(start >= 0, name);
		return source.slice(start, source.indexOf("\n}\n", start) + 3);
	};
	const script = `${definition("hex_nibble")}${definition("percent_decode")}
for value in "$@"; do if decoded=$(percent_decode "$value"); then printf 'ok[%s]\\n' "$decoded"; else printf 'fail\\n'; fi; done`;
	const result = spawnSyncCollect([
		"sh",
		"-c",
		script,
		"sh",
		"1.2.3-alpha.1",
		"1%2E2.3",
		"1.2%0A.3",
		"1.2.3%0a",
		"1%00",
	]);
	assert.equal(result.stdout.toString(), "ok[1.2.3-alpha.1]\nok[1.2.3]\nfail\nfail\nfail\n");
});

unixTest(
	"shell installer reinstalls a pinned release whose launcher is empty or no longer matches its recorded hash",
	() => {
		const fixture = createFixture();
		try {
			assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
			const launcher = join(versionDirectory(fixture, "1.0.0"), "atomic");
			const record = join(versionDirectory(fixture, "1.0.0"), ".atomic-launcher.sha256");
			writeFileSync(launcher, "");
			chmodSync(launcher, 0o755);
			assertReinstalled(fixture, fixture.run({ args: ["--ref", "1.0.0"] }), "1.0.0");
			assert.equal(
				readFileSync(record, "utf8"),
				`${createHash("sha256").update(readFileSync(launcher)).digest("hex")}\n`,
			);
			assert.ok(statSync(launcher).size > 0, "the reinstall did not restore the launcher");

			writeFileSync(launcher, `${readFileSync(launcher, "utf8")}\n# changed\n`);
			assertReinstalled(fixture, fixture.run({ args: ["--ref", "1.0.0"] }), "1.0.0");

			const offset = requestLogLength(fixture);
			assertSkipped(fixture, fixture.run({ args: ["--ref", "1.0.0"] }), "1.0.0");
			assert.equal(requestsSince(fixture, offset), "", "a verified pinned install needs no request");
		} finally {
			fixture.cleanup();
		}
	},
);

unixTest("shell installer resolves over the network for an install without a recorded launcher hash", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		rmSync(join(versionDirectory(fixture, "1.0.0"), ".atomic-launcher.sha256"));
		const offset = requestLogLength(fixture);
		assertSkipped(fixture, fixture.run({ args: ["--ref", "1.0.0"] }), "1.0.0");
		assert.match(
			requestsSince(fixture, offset),
			/HEAD https:\/\/github\.com\/bastani-inc\/atomic\/releases\/download\/1\.0\.0\/SHA256SUMS\n/u,
		);
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer still resolves the latest release through the github.com redirect", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ environment: { ATOMIC_FIXTURE_API_STATUS: "403" } }));
		assert.equal(currentVersion(fixture), "2.0.0");
		const requests = readFileSync(fixture.requestLog, "utf8");
		assert.match(requests, /HEAD https:\/\/github\.com\/bastani-inc\/atomic\/releases\/latest/u);
		assert.doesNotMatch(requests, /api\.github\.com|releases\/tag\//u);
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer fails closed when the exact-tag API response names a different release", () => {
	const fixture = createFixture();
	try {
		const result = fixture.run({
			args: ["--ref", "1.0.0"],
			environment: { ATOMIC_FIXTURE_TAGS_TAG: "2.0.0", ATOMIC_FIXTURE_WEB_FAIL: "1" },
		});
		assert.notEqual(result.exitCode, 0);
		assert.match(output(result), /returned release 2\.0\.0 for requested tag 1\.0\.0/u);

		const requests = readFileSync(fixture.requestLog, "utf8");
		assert.match(requests, /GET https:\/\/api\.github\.com\/repos\/bastani-inc\/atomic\/releases\/tags\/1\.0\.0/u);
		assert.doesNotMatch(requests, /GET [^\n]*releases\/download\//u);
		assert.ok(!existsSync(fixture.installRoot));
		assert.ok(!existsSync(fixture.binDir));
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer preserves trailing newlines in custom install and bin directories", () => {
	const fixture = createFixture();
	try {
		const installRoot = join(fixture.workspace, "install-newline\n");
		const binDir = join(fixture.workspace, "bin-newline\n");
		assertSuccess(
			fixture.run({
				args: ["--ref", "1.0.0"],
				environment: { ATOMIC_INSTALL_DIR: installRoot, ATOMIC_BIN_DIR: binDir },
			}),
		);

		assert.ok(existsSync(join(binDir, "atomic")), "launcher was not created in the requested bin directory");
		assert.ok(existsSync(join(installRoot, "versions", "1.0.0", "atomic")));
		assert.ok(!existsSync(join(fixture.workspace, "bin-newline")), "installer used a newline-trimmed bin directory");
		assert.ok(!existsSync(join(fixture.workspace, "install-newline")));

		const launcher = spawnSyncCollect(["/bin/sh", "-c", '"$1" --version', "sh", join(binDir, "atomic")], {
			env: { PATH: fixture.tools },
		});
		assert.equal(launcher.exitCode, 0, launcher.stderr.toString());
		assert.equal(launcher.stdout.toString().trim(), "1.0.0");
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer rejects launcher equality and ancestor containment before requests", () => {
	for (const paths of [
		{ install: "collision/atomic", bin: "collision" },
		{ install: "collision/./atomic", bin: "collision/nested/.." },
		{ install: "collision/atomic/data", bin: "collision" },
	]) {
		const fixture = createFixture();
		try {
			const result = fixture.run({
				args: ["--ref", "1.0.0"],
				environment: { ATOMIC_INSTALL_DIR: paths.install, ATOMIC_BIN_DIR: paths.bin },
			});
			assert.notEqual(result.exitCode, 0);
			assert.match(output(result), /cannot equal ATOMIC_BIN_DIR\/atomic or be inside that launcher path/u);
			assert.equal(readFileSync(fixture.requestLog, "utf8"), "");
			assert.deepEqual(readdirSync(fixture.tempRoot), []);
			assert.ok(!existsSync(join(fixture.workspace, "collision")));
		} finally {
			fixture.cleanup();
		}
	}

	const fixture = createFixture();
	try {
		const installRoot = "collision/atomic";
		assertSuccess(
			fixture.run({
				args: ["--ref", "1.0.0"],
				environment: { ATOMIC_INSTALL_DIR: installRoot, ATOMIC_BIN_DIR: "working-bin" },
			}),
		);
		const absoluteInstallRoot = join(fixture.workspace, installRoot);
		writeFileSync(join(absoluteInstallRoot, "versions", "1.0.0", "preserve.txt"), "old-state");
		writeFileSync(fixture.requestLog, "");
		const rejected = fixture.run({
			args: ["--ref", "2.0.0"],
			environment: { ATOMIC_INSTALL_DIR: "collision/./atomic", ATOMIC_BIN_DIR: "collision/nested/.." },
		});
		assert.notEqual(rejected.exitCode, 0);
		assert.match(output(rejected), /cannot equal ATOMIC_BIN_DIR\/atomic or be inside that launcher path/u);
		assert.equal(readFileSync(fixture.requestLog, "utf8"), "");
		assert.equal(readFileSync(join(absoluteInstallRoot, "versions", "1.0.0", "preserve.txt"), "utf8"), "old-state");
		assert.equal(basename(realpathSync(join(absoluteInstallRoot, "current"))), "1.0.0");
		const oldLauncher = spawnSyncCollect([join(fixture.workspace, "working-bin", "atomic"), "--version"], {
			env: { PATH: fixture.tools },
		});
		assert.equal(oldLauncher.exitCode, 0, oldLauncher.stderr.toString());
		assert.equal(oldLauncher.stdout.toString().trim(), "1.0.0");
		assert.deepEqual(readdirSync(fixture.tempRoot), []);
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer refuses to replace a pre-existing launcher directory", () => {
	const fixture = createFixture();
	try {
		const unexpectedLauncher = join(fixture.binDir, "atomic");
		mkdirSync(unexpectedLauncher, { recursive: true });
		writeFileSync(join(unexpectedLauncher, "keep.txt"), "caller-data");
		const result = fixture.run({ args: ["--ref", "1.0.0"] });
		assert.notEqual(result.exitCode, 0);
		assert.match(output(result), /unexpected directory; refusing to replace it/u);
		assert.equal(readFileSync(join(unexpectedLauncher, "keep.txt"), "utf8"), "caller-data");
		assert.equal(readFileSync(fixture.requestLog, "utf8"), "");
		assert.deepEqual(readdirSync(fixture.tempRoot), []);
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer resolves symlink aliases before collision preflight without mutation", () => {
	for (const existing of [false, true]) {
		const fixture = createFixture();
		try {
			const physicalParent = join(
				realpathSync(fixture.workspace),
				`physical collision ${existing ? "existing" : "fresh"}`,
			);
			const installRoot = join(physicalParent, "atomic");
			const binAlias = join(realpathSync(fixture.workspace), `bin alias ${existing ? "existing" : "fresh"}`);
			const workingBin = join(realpathSync(fixture.workspace), "working collision bin");
			mkdirSync(physicalParent);
			writeFileSync(join(physicalParent, "parent-marker.txt"), "keep-parent");
			symlinkSync(physicalParent, binAlias);

			if (existing) {
				assertSuccess(
					fixture.run({
						args: ["--ref", "1.0.0"],
						environment: { ATOMIC_INSTALL_DIR: installRoot, ATOMIC_BIN_DIR: workingBin },
					}),
				);
				writeFileSync(join(installRoot, "versions", "1.0.0", "preserve.txt"), "old-state");
				writeFileSync(fixture.requestLog, "");
			}

			const beforeParentEntries = readdirSync(physicalParent).sort();
			const rejected = fixture.run({
				args: ["--ref", "2.0.0"],
				environment: {
					ATOMIC_INSTALL_DIR: join(physicalParent, ".", "missing", "..", "atomic"),
					ATOMIC_BIN_DIR: join(binAlias, ".", "missing", ".."),
				},
			});
			assert.notEqual(rejected.exitCode, 0);
			assert.match(output(rejected), /cannot equal ATOMIC_BIN_DIR\/atomic or be inside that launcher path/u);
			assert.equal(readFileSync(fixture.requestLog, "utf8"), "");
			assert.deepEqual(readdirSync(fixture.tempRoot), []);
			assert.deepEqual(readdirSync(physicalParent).sort(), beforeParentEntries);
			assert.equal(readFileSync(join(physicalParent, "parent-marker.txt"), "utf8"), "keep-parent");
			assert.ok(lstatSync(binAlias).isSymbolicLink());

			if (existing) {
				assert.equal(readFileSync(join(installRoot, "versions", "1.0.0", "preserve.txt"), "utf8"), "old-state");
				assert.equal(basename(realpathSync(join(installRoot, "current"))), "1.0.0");
				const oldLauncher = spawnSyncCollect([join(workingBin, "atomic"), "--version"], {
					env: { PATH: fixture.tools },
				});
				assert.equal(oldLauncher.exitCode, 0, oldLauncher.stderr.toString());
				assert.equal(oldLauncher.stdout.toString().trim(), "1.0.0");
			} else {
				assert.ok(!existsSync(installRoot));
			}
		} finally {
			fixture.cleanup();
		}
	}
});

darwinRosettaFallbackTest("shell installer detects Rosetta with /usr/sbin/sysctl outside restricted PATH", () => {
	const fixture = createFixture();
	try {
		const result = fixture.run({
			args: ["--ref", "1.0.0"],
			os: "Darwin",
			arch: "x86_64",
			sysctl: false,
		});
		assertSuccess(result);
		assert.equal(
			readFileSync(join(fixture.installRoot, "current", "asset.txt"), "utf8"),
			"atomic-darwin-arm64.tar.gz",
		);
		assert.match(readFileSync(fixture.requestLog, "utf8"), /atomic-darwin-arm64\.tar\.gz$/mu);
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});
unixTest("shell installer selects every Darwin and Linux archive, including Rosetta and musl", () => {
	const cases = [
		[{ os: "Darwin", arch: "x86_64", arm64Sysctl: "1" }, "atomic-darwin-arm64.tar.gz"],
		[{ os: "Darwin", arch: "x86_64", arm64Sysctl: "0" }, "atomic-darwin-x64.tar.gz"],
		[{ os: "Linux", arch: "x86_64", libc: "ldd (GNU libc) 2.36" }, "atomic-linux-x64.tar.gz"],
		[
			{ os: "Linux", arch: "aarch64", libc: "GNU C Library stable release version 2.39" },
			"atomic-linux-arm64.tar.gz",
		],
		[{ os: "Linux", arch: "x86_64", libc: "musl libc" }, "atomic-linux-x64-musl.tar.gz"],
		[{ os: "Linux", arch: "arm64", libc: "musl libc" }, "atomic-linux-arm64-musl.tar.gz"],
	] as const;
	for (const [host, asset] of cases) {
		const fixture = createFixture();
		try {
			assertSuccess(fixture.run({ ...host, args: ["--ref", "1.0.0"] }));
			assert.equal(readFileSync(join(fixture.installRoot, "current", "asset.txt"), "utf8"), asset);
			assert.match(readFileSync(fixture.requestLog, "utf8"), new RegExp(`${asset.replaceAll(".", "\\.")}$`, "mu"));
		} finally {
			fixture.cleanup();
		}
	}
});

unixTest("shell installer validates the release launcher on install and upgrade", () => {
	for (const upgrade of [false, true]) {
		const fixture = createFixture();
		try {
			if (upgrade) assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
			const result = fixture.run({ args: ["--ref", "2.0.0"] });
			assertSuccess(result);
			assert.doesNotMatch(output(result), /unknown option/u);
			assert.equal(currentVersion(fixture), "2.0.0");
			assertNoTemporaryState(fixture);
		} finally {
			fixture.cleanup();
		}
	}
});

unixTest("shell installer rejects unsupported hosts and malformed invocations without network or install state", () => {
	for (const [options, message] of [
		[{ os: "FreeBSD" }, "unsupported operating system: FreeBSD"],
		[{ arch: "riscv64" }, "unsupported architecture: riscv64"],
		[{ libc: "uClibc 1.0.43" }, "unsupported Linux libc: uClibc"],
		[{ libc: "Android bionic libc" }, "unsupported Linux libc: bionic"],
		[{ libc: "mystery libc 9" }, "unsupported Linux libc: unknown"],
		[{ ldd: false }, "unable to identify Linux libc: ldd not found"],
		[{ environment: { ANDROID_ROOT: "/system" } }, "unsupported Linux libc: bionic"],
		[{ args: ["--ref"] }, "--ref requires a release tag"],
		[{ args: ["--ref="] }, "--ref requires a non-empty release tag"],
		[{ args: ["--unknown"] }, "unknown option: --unknown"],
	] as const) {
		const fixture = createFixture();
		try {
			const result = fixture.run(options);
			assert.notEqual(result.exitCode, 0);
			assert.match(output(result), new RegExp(message.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
			assert.equal(readFileSync(fixture.requestLog, "utf8"), "");
			assert.ok(!existsSync(fixture.installRoot));
			assertNoTemporaryState(fixture);
		} finally {
			fixture.cleanup();
		}
	}

	const fixture = createFixture();
	try {
		const help = fixture.run({ args: ["--help"] });
		assertSuccess(help);
		assert.match(help.stdout.toString(), /Usage:/u);
		assert.equal(readFileSync(fixture.requestLog, "utf8"), "");
	} finally {
		fixture.cleanup();
	}
});

unixTest("checksum and archive failures preserve an existing install and clean temporary state", () => {
	const cases = [
		"missing",
		"malformed",
		"duplicate",
		"mismatch",
		"download",
		"checksum-download",
		"extract",
		"staged-smoke",
	] as const;
	for (const failure of cases) {
		const fixture = createFixture();
		try {
			assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
			writeFileSync(join(fixture.installRoot, "versions", "1.0.0", "preserve.txt"), "old-state");
			const next = fixture.releases.get("2.0.0") as FixtureRelease;
			const target = "atomic-linux-x64.tar.gz";
			const targetArchive = next.assets.get(target) as string;
			const validHash = createHash("sha256").update(readFileSync(targetArchive)).digest("hex");
			let environment: Record<string, string> = {};
			switch (failure) {
				case "missing":
					next.checksums = next.checksums
						.split("\n")
						.filter((line) => !line.endsWith(target))
						.join("\n");
					break;
				case "malformed":
					next.checksums = `not-a-hash  ${target}\n`;
					break;
				case "duplicate":
					next.checksums = `${validHash}  ${target}\n${validHash}  ${target}\n`;
					break;
				case "mismatch":
					next.checksums = `${"0".repeat(64)}  ${target}\n`;
					break;
				case "download":
					environment = { ATOMIC_FIXTURE_FAIL_FILE: target };
					break;
				case "checksum-download":
					environment = { ATOMIC_FIXTURE_FAIL_FILE: "SHA256SUMS" };
					break;
				case "extract":
					writeFileSync(targetArchive, "not a tar archive");
					next.checksums = `${createHash("sha256").update("not a tar archive").digest("hex")}  ${target}\n`;
					break;
				case "staged-smoke":
					environment = { ATOMIC_FIXTURE_FAIL_STAGED_VERSION: "2.0.0" };
					break;
			}
			const result = fixture.run({ args: ["--ref", "2.0.0"], environment });
			assert.notEqual(result.exitCode, 0, `${failure} unexpectedly passed`);
			assert.equal(currentVersion(fixture), "1.0.0", failure);
			assert.equal(
				readFileSync(join(fixture.installRoot, "versions", "1.0.0", "preserve.txt"), "utf8"),
				"old-state",
			);
			assert.ok(!existsSync(join(fixture.installRoot, "versions", "2.0.0")));
			assertNoTemporaryState(fixture);
		} finally {
			fixture.cleanup();
		}
	}
});

unixTest(
	"forced same-version reinstall and upgrade are clean, idempotent, and roll back a final launcher failure",
	() => {
		const fixture = createFixture();
		try {
			assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
			const versionOne = join(fixture.installRoot, "versions", "1.0.0");
			writeFileSync(join(versionOne, "stale.txt"), "stale");
			assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
			assert.ok(
				existsSync(join(versionOne, "stale.txt")),
				"an unforced same-version rerun leaves the install alone",
			);
			assertSuccess(fixture.run({ args: ["--ref", "1.0.0", "--force"] }));
			assert.ok(!existsSync(join(versionOne, "stale.txt")));
			assert.equal(currentVersion(fixture), "1.0.0");

			const failed = fixture.run({
				args: ["--ref", "2.0.0"],
				environment: { ATOMIC_FIXTURE_FAIL_FINAL_VERSION: "2.0.0" },
			});
			assert.notEqual(failed.exitCode, 0);
			assert.match(output(failed), /installed atomic --version check failed/u);
			assert.equal(currentVersion(fixture), "1.0.0");
			assert.ok(existsSync(join(versionOne, "atomic")));
			assert.ok(!existsSync(join(fixture.installRoot, "versions", "2.0.0")));

			assertSuccess(fixture.run({ args: ["--ref", "2.0.0"] }));
			assert.equal(currentVersion(fixture), "2.0.0");
			assert.ok(existsSync(join(versionOne, "atomic")), "upgrade should retain older versions");
			assertNoTemporaryState(fixture);
		} finally {
			fixture.cleanup();
		}
	},
);

function upgradeInvocations(fixture: InstallerFixture): string[] {
	return existsSync(fixture.upgradeLog) ? readFileSync(fixture.upgradeLog, "utf8").split("\n").filter(Boolean) : [];
}

function intercomInvocations(fixture: InstallerFixture): string[] {
	return existsSync(fixture.intercomLog) ? readFileSync(fixture.intercomLog, "utf8").split("\n").filter(Boolean) : [];
}

unixTest("shell installer runs 'intercom upgrade' once through the newly installed launcher (#4538)", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		assert.deepEqual(upgradeInvocations(fixture), [`1.0.0 ${join(fixture.binDir, "atomic")}`]);
		assert.deepEqual(intercomInvocations(fixture), ["1.0.0 help stdin=null", "1.0.0 upgrade stdin=null"]);
		rmSync(fixture.upgradeLog, { force: true });

		const result = fixture.run({ args: ["--ref", "2.0.0"] });
		assertSuccess(result);
		assert.deepEqual(upgradeInvocations(fixture), [`2.0.0 ${join(fixture.binDir, "atomic")}`]);
		assert.equal(result.stderr.toString(), "");
		assert.match(result.stdout.toString(), /\nInstalled to [^\n]+\n/u);
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer only warns when 'intercom upgrade' fails after a committed install (#4538)", () => {
	const fixture = createFixture();
	try {
		const result = fixture.run({ args: ["--ref", "2.0.0"], environment: { ATOMIC_FIXTURE_UPGRADE_FAIL: "1" } });
		assertSuccess(result);
		assert.equal(upgradeInvocations(fixture).length, 1);
		assert.equal(currentVersion(fixture), "2.0.0");
		assert.match(result.stderr.toString(), /Error: fixture broker did not exit\n/u);
		assert.match(result.stderr.toString(), /^warning: installed atomic, but "atomic intercom upgrade" failed/mu);
		assert.match(result.stdout.toString(), /\nInstalled to [^\n]+\n/u);
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

unixTest(
	"shell installer never runs 'intercom upgrade' on a release without it, and asks 0.9.41 nothing at all (#4538)",
	() => {
		const fixture = createFixture();
		try {
			addRelease(fixture, "0.9.41");
			addRelease(fixture, "0.9.71");
			const prompt = fixture.run({ args: ["--ref", "0.9.41"] });
			assertSuccess(prompt);
			assert.equal(currentVersion(fixture), "0.9.41");
			assert.deepEqual(intercomInvocations(fixture), []);
			assert.equal(prompt.stderr.toString(), "");
			assert.match(prompt.stdout.toString(), /\nInstalled to [^\n]+\n/u);

			const withoutUpgrade = fixture.run({ args: ["--ref", "0.9.71"] });
			assertSuccess(withoutUpgrade);
			assert.equal(currentVersion(fixture), "0.9.71");
			assert.deepEqual(intercomInvocations(fixture), ["0.9.71 help stdin=null"]);
			assert.deepEqual(upgradeInvocations(fixture), []);
			assert.equal(withoutUpgrade.stderr.toString(), "");
			assert.match(withoutUpgrade.stdout.toString(), /\nInstalled to [^\n]+\n/u);
		} finally {
			fixture.cleanup();
		}
	},
);

unixTest(
	"shell installer piped into sh keeps the rest of its script from 'intercom upgrade', which reads no input (#4538)",
	() => {
		const fixture = createFixture();
		try {
			const result = fixture.run({
				args: ["--ref", "2.0.0"],
				piped: true,
				environment: { ATOMIC_FIXTURE_UPGRADE_DRAIN_STDIN: "1" },
			});
			assertSuccess(result);
			assert.deepEqual(intercomInvocations(fixture), ["2.0.0 help stdin=null", "2.0.0 upgrade stdin=null"]);
			assert.match(result.stdout.toString(), /\nInstalled to [^\n]+\n/u);
			assert.equal(currentVersion(fixture), "2.0.0");
		} finally {
			fixture.cleanup();
		}
	},
);

unixTest("shell installer does not run 'intercom upgrade' when nothing is installed (#4538)", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "2.0.0"] }));
		rmSync(fixture.upgradeLog, { force: true });

		const skipped = fixture.run({ args: ["--ref", "2.0.0"] });
		assertSuccess(skipped);
		assert.match(skipped.stdout.toString(), /already installed; skipping download/u);
		assert.deepEqual(upgradeInvocations(fixture), []);

		const failed = fixture.run({
			args: ["--ref", "1.0.0"],
			environment: { ATOMIC_FIXTURE_FAIL_FINAL_VERSION: "1.0.0" },
		});
		assert.notEqual(failed.exitCode, 0);
		assert.deepEqual(upgradeInvocations(fixture), []);
		assert.equal(currentVersion(fixture), "2.0.0");
	} finally {
		fixture.cleanup();
	}
});

function pointLauncherAtVersion(fixture: InstallerFixture, version: string): void {
	const launcher = join(fixture.binDir, "atomic");
	rmSync(launcher);
	symlinkSync(join(fixture.installRoot, "versions", version, "atomic"), launcher);
}

unixTest("POSIX rollback retries launcher restores and reports retained recovery backups", () => {
	const retryFixture = createFixture();
	try {
		assertSuccess(retryFixture.run({ args: ["--ref", "1.0.0"] }));
		// A launcher that points straight at a version, as older installers left it, is replaced (and backed up);
		// one that already points through `current` is left alone.
		pointLauncherAtVersion(retryFixture, "1.0.0");
		const failed = retryFixture.run({
			args: ["--ref", "2.0.0"],
			environment: {
				ATOMIC_FIXTURE_FAIL_FINAL_VERSION: "2.0.0",
				ATOMIC_FIXTURE_FAIL_RESTORE: "bin-once",
			},
		});
		assert.notEqual(failed.exitCode, 0);
		assert.match(output(failed), /failed to restore the previous atomic launcher/u);
		assert.equal(currentVersion(retryFixture), "1.0.0");
		const restored = spawnSyncCollect([join(retryFixture.binDir, "atomic"), "--version"], {
			env: { PATH: retryFixture.tools },
		});
		assert.equal(restored.exitCode, 0, restored.stderr.toString());
		assert.equal(restored.stdout.toString().trim(), "1.0.0");
		assertNoTemporaryState(retryFixture);
	} finally {
		retryFixture.cleanup();
	}

	const retainedFixture = createFixture();
	try {
		assertSuccess(retainedFixture.run({ args: ["--ref", "1.0.0"] }));
		// A launcher that points straight at a version, as older installers left it, is replaced (and backed up);
		// one that already points through `current` is left alone.
		pointLauncherAtVersion(retainedFixture, "1.0.0");
		const failed = retainedFixture.run({
			args: ["--ref", "2.0.0"],
			environment: {
				ATOMIC_FIXTURE_FAIL_FINAL_VERSION: "2.0.0",
				ATOMIC_FIXTURE_FAIL_RESTORE: "bin-always",
			},
		});
		assert.notEqual(failed.exitCode, 0);
		assert.match(output(failed), /rollback remains incomplete after 3 attempts; backups were retained for recovery/u);
		assert.equal(currentVersion(retainedFixture), "1.0.0");
		assert.ok(!existsSync(join(retainedFixture.binDir, "atomic")));
		const backupNames = readdirSync(retainedFixture.binDir).filter((name) => name.startsWith(".atomic-backup-"));
		assert.equal(backupNames.length, 1);
		const retained = spawnSyncCollect([join(retainedFixture.binDir, backupNames[0] as string), "--version"], {
			env: { PATH: retainedFixture.tools },
		});
		assert.equal(retained.exitCode, 0, retained.stderr.toString());
		assert.equal(retained.stdout.toString().trim(), "1.0.0");
		assert.deepEqual(readdirSync(retainedFixture.tempRoot), []);
	} finally {
		retainedFixture.cleanup();
	}
});

unixTest("failed POSIX installs remove every empty parent directory they created", () => {
	const fixture = createFixture();
	try {
		const createdRoot = join(fixture.workspace, "created parents");
		const result = fixture.run({
			args: ["--ref", "1.0.0"],
			environment: {
				ATOMIC_INSTALL_DIR: join(createdRoot, "install", "a", "root"),
				ATOMIC_BIN_DIR: join(createdRoot, "bin", "b", "root"),
				ATOMIC_FIXTURE_FAIL_FINAL_VERSION: "1.0.0",
			},
		});
		assert.notEqual(result.exitCode, 0);
		assert.match(output(result), /installed atomic --version check failed/u);
		assert.ok(!existsSync(createdRoot));
		assert.deepEqual(readdirSync(fixture.tempRoot), []);
	} finally {
		fixture.cleanup();
	}
});

unixTest("catchable signals after transaction moves restore the complete previous install", () => {
	// A forced reinstall of the active version points `current` at the staged copy, moves the old version aside, puts
	// a copy in place and points `current` back, each with one rename; the launcher already points through `current`.
	const cases = [
		["version-backup", "TERM"],
		["version-install", "INT"],
		["current-install", "INT"],
		["current-install", "TERM"],
	] as const;
	for (const [move, signal] of cases) {
		const fixture = createFixture();
		try {
			assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
			const versionOne = join(fixture.installRoot, "versions", "1.0.0");
			writeFileSync(join(versionOne, "preserve.txt"), `${move}-${signal}`);
			const interrupted = fixture.run({
				args: ["--ref", "1.0.0", "--force"],
				environment: {
					ATOMIC_FIXTURE_SIGNAL: signal,
					ATOMIC_FIXTURE_SIGNAL_AFTER_MOVE: move,
				},
			});
			assert.notEqual(interrupted.exitCode, 0, `${move} ${signal} unexpectedly passed`);
			assert.equal(readFileSync(join(versionOne, "preserve.txt"), "utf8"), `${move}-${signal}`);
			assert.equal(currentVersion(fixture), "1.0.0");
			const installed = spawnSyncCollect([join(fixture.binDir, "atomic"), "--version"], {
				env: { PATH: fixture.tools },
			});
			assert.equal(installed.exitCode, 0, `${move} ${signal}: ${installed.stderr.toString()}`);
			assert.equal(installed.stdout.toString().trim(), "1.0.0");
			assertNoTemporaryState(fixture);
		} finally {
			fixture.cleanup();
		}
	}
});

unixTest("shell installer rejects bin directories inside transaction-owned install paths before any request", () => {
	for (const binSuffix of ["current", "current/nested", "versions", "versions/1.0.0", "versions/1.2.3/bin"]) {
		const fixture = createFixture();
		try {
			const result = fixture.run({
				args: ["--ref", "1.0.0"],
				environment: { ATOMIC_BIN_DIR: join(fixture.installRoot, ...binSuffix.split("/")) },
			});
			assert.notEqual(result.exitCode, 0, binSuffix);
			assert.match(
				output(result),
				/ATOMIC_BIN_DIR cannot be inside ATOMIC_INSTALL_DIR\/(?:current|versions); the installer replaces that path/u,
				binSuffix,
			);
			assert.equal(readFileSync(fixture.requestLog, "utf8"), "", binSuffix);
			assert.deepEqual(readdirSync(fixture.tempRoot), [], binSuffix);
			assert.ok(!existsSync(fixture.installRoot), binSuffix);
		} finally {
			fixture.cleanup();
		}
	}

	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		writeFileSync(join(fixture.installRoot, "versions", "1.0.0", "preserve.txt"), "old-state");
		const currentAlias = join(fixture.workspace, "current alias");
		symlinkSync(join(fixture.installRoot, "current"), currentAlias);
		writeFileSync(fixture.requestLog, "");

		const rejected = fixture.run({
			args: ["--ref", "2.0.0"],
			environment: { ATOMIC_BIN_DIR: join(currentAlias, "bin") },
		});
		assert.notEqual(rejected.exitCode, 0);
		assert.match(output(rejected), /ATOMIC_BIN_DIR cannot be inside ATOMIC_INSTALL_DIR\/versions/u);
		assert.equal(readFileSync(fixture.requestLog, "utf8"), "");
		assert.deepEqual(readdirSync(fixture.tempRoot), []);
		assert.ok(!existsSync(join(fixture.installRoot, "versions", "2.0.0")));
		assert.ok(!existsSync(join(fixture.installRoot, "versions", "1.0.0", "bin")));
		assert.equal(readFileSync(join(fixture.installRoot, "versions", "1.0.0", "preserve.txt"), "utf8"), "old-state");
		assert.equal(currentVersion(fixture), "1.0.0");
	} finally {
		fixture.cleanup();
	}

	for (const ownedChild of ["current", "versions"]) {
		const fixture = createFixture();
		try {
			const aliasParent = join(fixture.workspace, `${ownedChild} alias parent`);
			const alias = join(aliasParent, `${ownedChild} alias`);
			mkdirSync(aliasParent);
			symlinkSync(join(fixture.installRoot, ownedChild), alias);
			for (const binSuffix of ["bin", "bin/"]) {
				const rejected = fixture.run({
					args: ["--ref", "1.0.0"],
					environment: { ATOMIC_BIN_DIR: `${alias}/${binSuffix}` },
				});
				assert.notEqual(rejected.exitCode, 0, `${ownedChild}/${binSuffix}`);
				assert.match(
					output(rejected),
					/ATOMIC_BIN_DIR contains an unresolved symbolic link; refusing an unresolvable path/u,
					`${ownedChild}/${binSuffix}`,
				);
				assert.equal(readFileSync(fixture.requestLog, "utf8"), "", `${ownedChild}/${binSuffix}`);
				assert.deepEqual(readdirSync(fixture.tempRoot), [], `${ownedChild}/${binSuffix}`);
				assert.ok(!existsSync(fixture.installRoot), `${ownedChild}/${binSuffix}`);
			}
			assert.ok(lstatSync(alias).isSymbolicLink(), ownedChild);
		} finally {
			fixture.cleanup();
		}
	}
	for (const ownedChild of ["current", "versions"]) {
		const fixture = createFixture();
		try {
			const aliasParent = join(fixture.workspace, `${ownedChild} install alias parent`);
			const alias = join(aliasParent, `${ownedChild} install alias`);
			mkdirSync(aliasParent);
			symlinkSync(join(fixture.installRoot, ownedChild), alias);
			const rejected = fixture.run({
				args: ["--ref", "1.0.0"],
				environment: { ATOMIC_INSTALL_DIR: join(alias, "nested") },
			});
			assert.notEqual(rejected.exitCode, 0, ownedChild);
			assert.match(
				output(rejected),
				/ATOMIC_INSTALL_DIR contains an unresolved symbolic link; refusing an unresolvable path/u,
				ownedChild,
			);
			assert.equal(readFileSync(fixture.requestLog, "utf8"), "", ownedChild);
			assert.deepEqual(readdirSync(fixture.tempRoot), [], ownedChild);
			assert.ok(!existsSync(fixture.installRoot), ownedChild);
			assert.ok(lstatSync(alias).isSymbolicLink(), ownedChild);
		} finally {
			fixture.cleanup();
		}
	}
	const acceptedFixture = createFixture();
	try {
		const nestedBin = join(acceptedFixture.installRoot, "bin");
		assertSuccess(acceptedFixture.run({ args: ["--ref", "1.0.0"], environment: { ATOMIC_BIN_DIR: nestedBin } }));
		const installed = spawnSyncCollect([join(nestedBin, "atomic"), "--version"], {
			env: { PATH: acceptedFixture.tools },
		});
		assert.equal(installed.exitCode, 0, installed.stderr.toString());
		assert.equal(installed.stdout.toString().trim(), "1.0.0");
	} finally {
		acceptedFixture.cleanup();
	}
});

unixTest("shell installer accepts GNU sha256sum binary-mode rows", () => {
	const fixture = createFixture();
	try {
		for (const release of fixture.releases.values()) {
			release.checksums = release.checksums.replace(/^([0-9a-f]{64}) {2}/gmu, "$1 *");
		}
		assert.match(fixture.releases.get("1.0.0")?.checksums ?? "", /^[0-9a-f]{64} \*atomic-linux-x64\.tar\.gz$/mu);
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		assert.equal(currentVersion(fixture), "1.0.0");
		assert.ok(existsSync(join(fixture.binDir, "atomic")));
	} finally {
		fixture.cleanup();
	}
});

unixTest("shell installer restricts owner-only modes to temporary state and installs with the caller's umask", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"], umask: "022" }));
		const versionPath = join(fixture.installRoot, "versions", "1.0.0");
		for (const directory of [
			fixture.installRoot,
			join(fixture.installRoot, "versions"),
			versionPath,
			fixture.binDir,
		]) {
			assert.equal((statSync(directory).mode & 0o777).toString(8), "755", directory);
		}
		assert.equal((statSync(join(versionPath, "package.json")).mode & 0o777).toString(8), "644");
		assert.equal((statSync(join(versionPath, "atomic")).mode & 0o777).toString(8), "755");
		assert.equal((statSync(join(versionPath, "builtin")).mode & 0o777).toString(8), "755");
		const requests = readFileSync(fixture.requestLog, "utf8");
		assert.doesNotMatch(requests, /AUTH_MODE/u);
	} finally {
		fixture.cleanup();
	}

	const tokenFixture = createFixture();
	try {
		assertSuccess(
			tokenFixture.run({
				args: ["--ref", "1.0.0"],
				umask: "022",
				environment: { ATOMIC_FIXTURE_WEB_FAIL: "1", GITHUB_TOKEN: "github-token" },
			}),
		);
		assert.match(readFileSync(tokenFixture.requestLog, "utf8"), /AUTH_MODE 600/u);
		assert.equal((statSync(tokenFixture.binDir).mode & 0o777).toString(8), "755");
	} finally {
		tokenFixture.cleanup();
	}
});

/** The lock line a running installer writes: its pid, its start time from /proc (when readable) and a transaction id. */
function installLockLine(pid: number, start?: string): string {
	let started = start;
	if (started === undefined) {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			started = stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[19] ?? "";
		} catch {
			started = "";
		}
	}
	return `${pid} ${started} ${pid}.0\n`;
}

unixTest("a second installer waits for the one holding the install lock and never touches its install", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		const lockPath = join(fixture.installRoot, ".install.lock");
		// This test process stands in for a live installer that holds the lock.
		writeFileSync(lockPath, installLockLine(process.pid));
		const blocked = fixture.run({ args: ["--ref", "2.0.0"], environment: { ATOMIC_INSTALL_LOCK_TIMEOUT: "1" } });
		assert.notEqual(blocked.exitCode, 0);
		assert.match(output(blocked), /Waiting for another atomic installer \(process \d+\) to finish/u);
		assert.match(output(blocked), /another atomic installer \(process \d+\) is still running/u);
		assert.equal(currentVersion(fixture), "1.0.0");
		assert.ok(!existsSync(join(fixture.installRoot, "versions", "2.0.0")));
		assert.equal(readFileSync(lockPath, "utf8"), installLockLine(process.pid));
		rmSync(lockPath);
		assertSuccess(fixture.run({ args: ["--ref", "2.0.0"] }));
		assert.equal(currentVersion(fixture), "2.0.0");
		assert.ok(!existsSync(lockPath));
	} finally {
		fixture.cleanup();
	}
});

unixTest("an install lock left by an installer that is gone is taken over", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		const lockPath = join(fixture.installRoot, ".install.lock");
		const exited = spawnSyncCollect(["/bin/sh", "-c", "echo $$"], {});
		const exitedPid = Number(exited.stdout.toString().trim());
		for (const line of [
			installLockLine(exitedPid, "1"),
			// A running process with the recorded pid but another start time is not the installer that took the lock.
			installLockLine(process.pid, "1"),
			"",
		]) {
			writeFileSync(lockPath, line);
			// A waiter that was killed while it took over the lock left its takeover directory behind.
			mkdirSync(`${lockPath}.takeover`);
			writeFileSync(join(`${lockPath}.takeover`, "owner"), installLockLine(exitedPid, "1"));
			const result = fixture.run({
				args: ["--ref", "2.0.0", "--force"],
				environment: { ATOMIC_INSTALL_LOCK_TIMEOUT: "30" },
			});
			assertSuccess(result);
			assert.equal(currentVersion(fixture), "2.0.0");
			assert.ok(!existsSync(lockPath), `the lock ${JSON.stringify(line)} was left behind`);
			assert.ok(!existsSync(`${lockPath}.takeover`));
			assertNoTemporaryState(fixture);
		}
	} finally {
		fixture.cleanup();
	}
});

unixTest("an installer removes what a killed earlier installer left in the install root", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		const versions = join(fixture.installRoot, "versions");
		mkdirSync(join(versions, ".stage-77.0", "node_modules"), { recursive: true });
		mkdirSync(join(versions, ".backup-77.0"));
		mkdirSync(join(versions, ".tmp-77.0"));
		symlinkSync("versions/1.0.0", join(fixture.installRoot, ".current-77.0"));
		symlinkSync("versions/1.0.0", join(fixture.installRoot, ".current-backup-77.0"));
		symlinkSync(join(fixture.installRoot, "current", "atomic"), join(fixture.binDir, ".atomic-77.0"));
		symlinkSync(join(fixture.installRoot, "current", "atomic"), join(fixture.binDir, ".atomic-backup-77.0"));
		assertSuccess(fixture.run({ args: ["--ref", "2.0.0"] }));
		assert.equal(currentVersion(fixture), "2.0.0");
		assertNoTemporaryState(fixture);
		assert.ok(!existsSync(join(versions, ".tmp-77.0")));
		assert.deepEqual(readdirSync(versions).sort(), ["1.0.0", "2.0.0"]);
	} finally {
		fixture.cleanup();
	}
});

unixTest(
	"an installer killed while it replaces the active version leaves `current` pointing at a complete version",
	() => {
		for (const move of ["version-backup", "version-install", "current-install"] as const) {
			const fixture = createFixture();
			try {
				assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
				const killed = fixture.run({
					args: ["--ref", "1.0.0", "--force"],
					environment: { ATOMIC_FIXTURE_SIGNAL: "KILL", ATOMIC_FIXTURE_SIGNAL_AFTER_MOVE: move },
				});
				assert.notEqual(killed.exitCode, 0, `${move}: the installer was not killed`);
				const launcher = spawnSyncCollect([join(fixture.binDir, "atomic"), "--version"], {
					env: { PATH: fixture.tools },
				});
				assert.equal(launcher.exitCode, 0, `${move}: ${launcher.stderr.toString()}`);
				assert.equal(launcher.stdout.toString().trim(), "1.0.0");
				// A killed installer cannot remove its own scratch directory under TMPDIR; the system's temp cleanup does.
				for (const scratch of readdirSync(fixture.tempRoot))
					rmSync(join(fixture.tempRoot, scratch), { recursive: true });
				// The next run takes over the killed installer's lock and clears what it left in the install root.
				assertSuccess(fixture.run({ args: ["--ref", "1.0.0", "--force"] }));
				assert.equal(currentVersion(fixture), "1.0.0");
				assert.ok(!existsSync(join(fixture.installRoot, ".install.lock")));
				assertNoTemporaryState(fixture);
			} finally {
				fixture.cleanup();
			}
		}
	},
);

unixTest("an installer leaves another install root's launcher leftovers in a shared bin directory alone", () => {
	const fixture = createFixture();
	try {
		const otherRoot = join(fixture.workspace, "other root");
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		// Another install root's installer, sharing this bin directory, is mid-transaction: its launcher backup and
		// its next launcher point into that root, which this installer's lock does not cover.
		const otherBackup = join(fixture.binDir, ".atomic-backup-55.0");
		const otherNext = join(fixture.binDir, ".atomic-55.0");
		symlinkSync(join(otherRoot, "current", "atomic"), otherBackup);
		symlinkSync(join(otherRoot, "current", "atomic"), otherNext);
		// This root's own leftovers still go.
		symlinkSync(join(fixture.installRoot, "current", "atomic"), join(fixture.binDir, ".atomic-backup-77.0"));
		assertSuccess(fixture.run({ args: ["--ref", "2.0.0"] }));
		assert.equal(currentVersion(fixture), "2.0.0");
		assert.equal(readlinkSync(otherBackup), join(otherRoot, "current", "atomic"));
		assert.equal(readlinkSync(otherNext), join(otherRoot, "current", "atomic"));
		assert.ok(!lstatSync(join(fixture.binDir, ".atomic-backup-77.0"), { throwIfNoEntry: false }));
	} finally {
		fixture.cleanup();
	}
});

unixTest("installers read a lock owner's start time the same way whatever their time zone and locale", () => {
	const source = readFileSync(installerPath, "utf8");
	const start = source.indexOf("process_start_of() {");
	const body = source.slice(start, source.indexOf("\n}\n", start) + 3);
	const workspace = mkdtempSync(join(tmpdir(), "atomic-sh-lstart-"));
	try {
		const bin = join(workspace, "bin");
		mkdirSync(bin);
		symlinkSync(resolveExecutable("tr"), join(bin, "tr"));
		// Like macOS ps: lstart is formatted with strftime(%c) in the caller's time zone and locale.
		writeExecutable(
			join(bin, "ps"),
			[
				"#!/bin/sh",
				`printf "%s %s\\n" "${shellExpansion("TZ:-local")}" "${shellExpansion("LC_ALL:-default")}"`,
			].join("\n"),
		);
		// A pid with no /proc entry reaches the ps branch, as on macOS.
		const script = `${body}\nprocess_start_of 2147483646\n`;
		const read = (tz: string, locale: string) =>
			spawnSyncCollect(["/bin/sh", "-c", script], { env: { PATH: bin, TZ: tz, LC_ALL: locale } }).stdout.toString();
		assert.equal(read("America/New_York", "de_DE.UTF-8"), read("Asia/Tokyo", "fr_FR.UTF-8"));
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

unixTest("without mv -T or -h, installs, upgrades, forced reinstalls and rollbacks still work", () => {
	const fixture = createFixture();
	try {
		const plain = { ATOMIC_FIXTURE_MV_PLAIN: "1" };
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"], environment: plain }));
		assertSuccess(fixture.run({ args: ["--ref", "2.0.0"], environment: plain }));
		assert.equal(currentVersion(fixture), "2.0.0");
		assertSuccess(fixture.run({ args: ["--ref", "2.0.0", "--force"], environment: plain }));
		assert.equal(currentVersion(fixture), "2.0.0");
		const interrupted = fixture.run({
			args: ["--ref", "1.0.0"],
			environment: { ...plain, ATOMIC_FIXTURE_SIGNAL: "TERM", ATOMIC_FIXTURE_SIGNAL_AFTER_MOVE: "current-backup" },
		});
		assert.notEqual(interrupted.exitCode, 0);
		assert.equal(currentVersion(fixture), "2.0.0");
		const launcher = spawnSyncCollect([join(fixture.binDir, "atomic"), "--version"], {
			env: { PATH: fixture.tools },
		});
		assert.equal(launcher.stdout.toString().trim(), "2.0.0");
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

unixTest("an installed version whose launcher differs from the release is replaced, not reused", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		assertSuccess(fixture.run({ args: ["--ref", "2.0.0"] }));
		const oldLauncher = join(fixture.installRoot, "versions", "1.0.0", "atomic");
		const original = readFileSync(oldLauncher);
		writeFileSync(oldLauncher, Buffer.concat([original, Buffer.from("\n# changed\n")]));
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		assert.equal(currentVersion(fixture), "1.0.0");
		assert.deepEqual(readFileSync(oldLauncher), original);
		assertNoTemporaryState(fixture);
	} finally {
		fixture.cleanup();
	}
});

unixTest("a reused version installed before launcher hashes were recorded gets its record", () => {
	const fixture = createFixture();
	try {
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		assertSuccess(fixture.run({ args: ["--ref", "2.0.0"] }));
		const versionOne = join(fixture.installRoot, "versions", "1.0.0");
		const record = join(versionOne, ".atomic-launcher.sha256");
		const recorded = readFileSync(record, "utf8");
		rmSync(record);
		writeFileSync(join(versionOne, "kept.txt"), "kept");
		assertSuccess(fixture.run({ args: ["--ref", "1.0.0"] }));
		assert.equal(currentVersion(fixture), "1.0.0");
		assert.equal(readFileSync(join(versionOne, "kept.txt"), "utf8"), "kept", "the complete version was not reused");
		assert.equal(readFileSync(record, "utf8"), recorded);
	} finally {
		fixture.cleanup();
	}
});
