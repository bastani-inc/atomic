import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test, vi } from "vitest";
import {
	makeTempDirectory,
	removeTempDirectory,
	spawnProcess,
	spawnSyncCollect,
} from "../../../test/helpers/runtime.js";
import { updateBinaryInstall } from "../src/binary-self-update.js";
import { findBinaryInstall } from "../src/config-binary-install.js";

const windows = process.platform === "win32";
const supported = windows || process.platform === "darwin" || process.platform === "linux";
const dirs: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) removeTempDirectory(dir);
});

const WINDOWS_FIXTURE = `
using System;
using System.IO;
public static class TestAtomic {
    public static void Main(string[] args) {
        string command = String.Join(" ", args);
        if (command == "--wait-for-restart") {
            Console.WriteLine("ready");
            Console.ReadLine();
        }
        string version = File.ReadAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "fixture-version"));
        if (command == "--wait-for-restart") Console.WriteLine(version);
        if (command == "--version") Console.WriteLine(version);
        if (command == "intercom --help") Console.WriteLine("  atomic intercom upgrade");
        if (command == "intercom upgrade") File.WriteAllText(Environment.GetEnvironmentVariable("ATOMIC_UPDATE_TEST_MARKER"), version);
    }
}
`;

function powershell(command: string, variables: NodeJS.ProcessEnv): string {
	const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'\n${command}`, "utf16le").toString("base64");
	const result = spawnSyncCollect(["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
		env: { ...process.env, ...variables },
	});
	assert.equal(result.exitCode, 0, result.stderr.toString());
	return result.stdout.toString().trim();
}

interface ReleaseFixtureOptions {
	tag?: string;
	installerSource?: string;
	withoutInstaller?: boolean;
	monolithic?: boolean;
	/** Terminate the actual transaction, not a mock of the install filesystem. */
	interruptBefore?: string;
}

function fixture(options: ReleaseFixtureOptions = {}) {
	const dir = makeTempDirectory("atomic-release-update-");
	dirs.push(dir);
	for (const name of [
		"ATOMIC_OFFLINE",
		"PI_OFFLINE",
		"ATOMIC_VERSION",
		"ATOMIC_FORCE_INSTALL",
		"ATOMIC_RELEASE_BASE_URL",
	]) {
		vi.stubEnv(name, undefined);
	}
	const install = join(dir, "custom install");
	const binDir = join(dir, "custom launcher");
	const existing = join(install, "versions", "1.0.0");
	const payload = join(dir, "atomic");
	const marker = join(dir, "intercom-upgraded");
	const filename = windows ? "atomic.exe" : "atomic";
	const oldLauncher = join(existing, filename);
	const tag = options.tag ?? "1.1.0";
	for (const path of [existing, payload]) {
		mkdirSync(join(path, "builtin"), { recursive: true });
		mkdirSync(join(path, "node_modules"));
		writeFileSync(join(path, "builtin", "fixture.txt"), "builtin");
		writeFileSync(join(path, "node_modules", "fixture.txt"), "dependency");
		if (path === existing || !options.monolithic) {
			for (const file of ["app.js", "native-modifiers.js", "native-module-path.js", "native-platform.js"]) {
				writeFileSync(join(path, file), file);
			}
		}
		const version = path === existing ? "1.0.0" : tag;
		writeFileSync(join(path, "package.json"), JSON.stringify({ version }));
		writeFileSync(join(path, "fixture-version"), version);
		if (!windows) {
			writeFileSync(
				join(path, filename),
				`#!/bin/sh\nlauncher=$0\nif [ -L "$launcher" ]; then launcher=$(readlink "$launcher"); fi\nversion=$(cat "\${launcher%/*}/fixture-version")\ncase "$*" in\n  --version) echo "$version" ;;\n  'intercom --help') echo '  atomic intercom upgrade' ;;\n  'intercom upgrade') printf %s "$version" > "$ATOMIC_UPDATE_TEST_MARKER" ;;\nesac\n`,
			);
			chmodSync(join(path, filename), 0o755);
		}
	}
	mkdirSync(binDir);
	const installer = windows ? "install.ps1" : "install.sh";
	const source = fileURLToPath(new URL(`../../../${installer}`, import.meta.url));
	if (options.withoutInstaller) {
		copyFileSync(source, join(existing, installer));
	} else if (options.installerSource !== undefined) {
		writeFileSync(join(payload, installer), options.installerSource);
	} else if (options.interruptBefore) {
		const text = readFileSync(source, "utf8").replace(/\r\n/g, "\n");
		const cut = options.interruptBefore;
		assert.equal(text.split(cut).length, 2, `the interruption point must be unique: ${cut}`);
		writeFileSync(
			join(payload, installer),
			text.replace(cut, () => `${windows ? "Stop-Process -Id $PID -Force" : "kill -KILL $$"}\n${cut}`),
		);
	} else copyFileSync(source, join(payload, installer));
	let executable: string;
	let shim: string;
	let readActiveVersion: () => string;
	let archive: Buffer;
	if (windows) {
		powershell(
			`Add-Type -TypeDefinition @'\n${WINDOWS_FIXTURE}\n'@ -Language CSharp -OutputAssembly $env:FIXTURE_EXE -OutputType ConsoleApplication`,
			{ FIXTURE_EXE: oldLauncher },
		);
		copyFileSync(oldLauncher, join(payload, filename));
		symlinkSync(existing, join(install, "current"), "junction");
		symlinkSync(existing, join(binDir, "atomic-current"), "junction");
		shim = join(binDir, "atomic.cmd");
		writeFileSync(shim, '@echo off\r\n"%~dp0atomic-current\\atomic.exe" %*\r\nexit /b %ERRORLEVEL%\r\n');
		executable = join(binDir, "atomic-current", filename);
		readActiveVersion = () =>
			powershell(`& $env:ComSpec /d /c ('"' + $env:FIXTURE_SHIM + '" --version')\nexit $LASTEXITCODE`, {
				FIXTURE_SHIM: shim,
			});
		const zip = join(dir, "release.zip");
		powershell('Compress-Archive -Path (Join-Path $env:FIXTURE_PAYLOAD "*") -DestinationPath $env:FIXTURE_ZIP', {
			FIXTURE_PAYLOAD: payload,
			FIXTURE_ZIP: zip,
		});
		archive = readFileSync(zip);
	} else {
		symlinkSync("versions/1.0.0", join(install, "current"));
		shim = join(binDir, "atomic");
		symlinkSync(join(install, "current", "atomic"), shim);
		executable = shim;
		readActiveVersion = () => spawnSyncCollect([shim, "--version"]).stdout.toString().trim();
		const tar = join(dir, "release.tar.gz");
		const result = spawnSyncCollect(["tar", "-czf", tar, "-C", dir, "atomic"]);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		archive = readFileSync(tar);
	}
	for (const key of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(key, dir);
	vi.stubEnv("ATOMIC_UPDATE_TEST_MARKER", marker);
	return { install, executable, shim, archive, marker, oldLauncher, readActiveVersion, tag };
}

async function withRelease(
	{ archive, tag }: ReturnType<typeof fixture>,
	check: (urls: { releases: string; api: string }, requests: string[]) => Promise<void>,
	options: { checksum?: string; archiveResponse?: (response: ServerResponse) => void; latest?: string } = {},
): Promise<void> {
	const requests: string[] = [];
	const names = [
		{ platform: "darwin", ext: "tar.gz" },
		{ platform: "linux", ext: "tar.gz" },
		{ platform: "windows", ext: "zip" },
	].flatMap(({ platform, ext }) =>
		["x64", "arm64"].flatMap((arch) => [
			`atomic-${platform}-${arch}.${ext}`,
			...(platform === "linux" ? [`atomic-linux-${arch}-musl.${ext}`] : []),
		]),
	);
	const hash = options.checksum ?? createHash("sha256").update(archive).digest("hex");
	const server = createServer((request, response) => {
		const url = request.url ?? "";
		requests.push(url);
		if (url === "/releases/latest")
			response.writeHead(302, { Location: `/releases/tag/${options.latest ?? tag}` }).end();
		else if (url === "/api?per_page=100")
			response.end(
				JSON.stringify([
					{ tag_name: tag, prerelease: true },
					{ tag_name: "1.0.0" },
					{ tag_name: "999.0.0-alpha.1", draft: true },
				]),
			);
		else if (url === `/releases/download/${tag}/SHA256SUMS`)
			response.end(`${names.map((asset) => `${hash} *${asset}`).join("\n")}\n`);
		else if (names.some((asset) => url === `/releases/download/${tag}/${asset}`)) {
			if (options.archiveResponse) options.archiveResponse(response);
			else response.end(archive);
		} else response.writeHead(404).end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const base = `http://127.0.0.1:${address.port}`;
		await check({ releases: `${base}/releases`, api: `${base}/api` }, requests);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}

test.skipIf(!supported)(
	"updates a verified release into the custom install without replacing the old payload (#6841)",
	async () => {
		const input = fixture();
		await withRelease(input, async (urls, requests) => {
			assert.deepEqual(await updateBinaryInstall({ ...urls, executable: input.executable }), {
				status: "updated",
				previous: "1.0.0",
				version: "1.1.0",
			});
			assert.equal(input.readActiveVersion(), "1.1.0");
			assert.equal(spawnSyncCollect([input.oldLauncher, "--version"]).stdout.toString().trim(), "1.0.0");
			assert.equal(readFileSync(input.marker, "utf8"), "1.1.0");
			assert.equal(requests.length, 3);
		});
	},
);

test.skipIf(!supported)("rolls back to a verified archive without its own installer (#6841)", async () => {
	const input = fixture({ tag: "0.10.18", withoutInstaller: true });
	await withRelease(input, async (urls, requests) => {
		assert.deepEqual(await updateBinaryInstall({ ...urls, executable: input.executable, version: "0.10.18" }), {
			status: "updated",
			previous: "1.0.0",
			version: "0.10.18",
		});
		assert.equal(input.readActiveVersion(), "0.10.18");
		assert.equal(spawnSyncCollect([input.oldLauncher, "--version"]).stdout.toString().trim(), "1.0.0");
		assert.equal(readFileSync(input.marker, "utf8"), "0.10.18");
		assert.equal(requests.length, 2);
	});
});

test.skipIf(!supported)("rolls back to the first bundled-binary archive layout (#6841)", async () => {
	const input = fixture({ tag: "0.8.30-alpha.1", withoutInstaller: true, monolithic: true });
	await withRelease(input, async (urls) => {
		assert.equal(
			(await updateBinaryInstall({ ...urls, executable: input.executable, version: input.tag })).version,
			"0.8.30-alpha.1",
		);
		assert.equal(input.readActiveVersion(), "0.8.30-alpha.1");
		assert.equal(existsSync(input.marker), false);
	});
});

test.skipIf(!supported)(
	"rejects versions older than the first platform archive without downloading (#6841)",
	async () => {
		const input = fixture();
		await withRelease(input, async (urls, requests) => {
			await assert.rejects(
				updateBinaryInstall({ ...urls, executable: input.executable, version: "0.8.29" }),
				/0\.8\.29.*oldest supported archive.*(?:0\.8\.30-alpha\.1|0\.9\.11-alpha\.11)/i,
			);
			assert.deepEqual(requests, []);
			assert.equal(input.readActiveVersion(), "1.0.0");
		});
	},
);

test.skipIf(windows || !supported)(
	"fails when a bundled installer masks its parse error and leaves current unchanged (#6841)",
	async () => {
		const input = fixture({ installerSource: "#!/bin/sh\ntrap 'exit 0' 0\nif )\n" });
		await withRelease(input, async (urls) => {
			await assert.rejects(
				updateBinaryInstall({ ...urls, executable: input.executable }),
				/current launcher still points to 1\.0\.0.*reinstall/i,
			);
			assert.equal(readlinkSync(join(input.install, "current")), "versions/1.0.0");
			assert.equal(input.readActiveVersion(), "1.0.0");
			assert.equal(existsSync(input.marker), false);
		});
	},
);

test.skipIf(windows || !supported)(
	"checks the version the activated binary actually runs, not just its directory name (#6841)",
	async () => {
		const input = fixture({
			installerSource: `#!/bin/sh
set -eu
cd "$ATOMIC_INSTALL_DIR"
cp -R versions/1.0.0 versions/1.1.0
rm current
ln -s versions/1.1.0 current
`,
		});
		await withRelease(input, async (urls) => {
			await assert.rejects(
				updateBinaryInstall({ ...urls, executable: input.executable }),
				/Could not update atomic to 1\.1\.0: the active binary reports 1\.0\.0.*reinstall/i,
			);
			assert.equal(input.readActiveVersion(), "1.0.0");
		});
	},
);

test.skipIf(!windows)("updates while Windows still has the old executable open (#6841)", async () => {
	const input = fixture();
	const old = spawnProcess([input.shim, "--wait-for-restart"], { stdin: "pipe", stdout: "pipe" });
	assert.ok(old.stdout && old.stdin);
	const lines = old.stdout.getReader();
	try {
		assert.equal(
			Buffer.from((await lines.read()).value ?? [])
				.toString()
				.trim(),
			"ready",
		);
		await withRelease(input, async (urls) => {
			assert.equal((await updateBinaryInstall({ ...urls, executable: input.executable })).status, "updated");
			assert.equal(input.readActiveVersion(), "1.1.0");
		});
		old.stdin.end("continue\n");
		assert.equal(
			Buffer.from((await lines.read()).value ?? [])
				.toString()
				.trim(),
			"1.0.0",
		);
		assert.equal(await old.exited, 0);
	} finally {
		if (!old.stdin.writableEnded) old.stdin.end();
		await old.exited;
	}
});

test.skipIf(!supported)(
	"reports an already-current binary without requesting the archive or running Intercom (#6841)",
	async () => {
		const input = fixture();
		await withRelease(
			input,
			async (urls, requests) => {
				assert.deepEqual(await updateBinaryInstall({ ...urls, executable: input.executable }), {
					status: "current",
					version: "1.0.0",
				});
				assert.deepEqual(requests, ["/releases/latest"]);
				assert.equal(input.readActiveVersion(), "1.0.0");
				assert.equal(existsSync(input.marker), false);
			},
			{ latest: "1.0.0" },
		);
	},
);

test.skipIf(!supported)(
	"does not execute the installer or switch the launcher on checksum mismatch (#6841)",
	async () => {
		const input = fixture();
		await withRelease(
			input,
			async (urls) => {
				await assert.rejects(
					updateBinaryInstall({ ...urls, executable: input.executable }),
					/checksum verification failed/i,
				);
				assert.equal(input.readActiveVersion(), "1.0.0");
				assert.equal(existsSync(input.marker), false);
				assert.equal(existsSync(join(input.install, "versions", "1.1.0")), false);
			},
			{ checksum: "0".repeat(64) },
		);
	},
);

test.skipIf(!supported)(
	"leaves the installed version working if the archive download is interrupted (#6841)",
	async () => {
		const input = fixture();
		await withRelease(
			input,
			async (urls) => {
				await assert.rejects(updateBinaryInstall({ ...urls, executable: input.executable }));
				assert.equal(input.readActiveVersion(), "1.0.0");
				assert.equal(existsSync(input.marker), false);
			},
			{
				archiveResponse: (response) => {
					response.writeHead(200, { "Content-Length": input.archive.length });
					response.write(input.archive.subarray(0, 40), () => response.destroy());
				},
			},
		);
	},
);

test.skipIf(!supported)("chooses a published prerelease only after opt-in (#6841)", async () => {
	const input = fixture({ tag: "1.1.0-alpha.1" });
	await withRelease(input, async (urls, requests) => {
		assert.equal(
			(await updateBinaryInstall({ ...urls, executable: input.executable, prerelease: true })).version,
			"1.1.0-alpha.1",
		);
		assert.equal(input.readActiveVersion(), "1.1.0-alpha.1");
		assert.equal(requests[0], "/api?per_page=100");
	});
});

test.skipIf(!supported)("uses the exact requested release without consulting the release API (#6841)", async () => {
	const input = fixture({ tag: "0.9.99" });
	await withRelease(input, async (urls, requests) => {
		assert.equal(
			(await updateBinaryInstall({ ...urls, executable: input.executable, version: "0.9.99" })).version,
			"0.9.99",
		);
		assert.equal(input.readActiveVersion(), "0.9.99");
		assert.equal(requests[0], "/releases/download/0.9.99/SHA256SUMS");
	});
});

test.skipIf(!supported)("offline mode makes no release requests (#6841)", async () => {
	const input = fixture();
	vi.stubEnv("ATOMIC_OFFLINE", "1");
	await withRelease(input, async (urls, requests) => {
		await assert.rejects(updateBinaryInstall({ ...urls, executable: input.executable }), /offline mode/);
		assert.deepEqual(requests, []);
	});
});

test.skipIf(!supported || windows || process.getuid?.() === 0)(
	"identifies an unwritable install before downloading the archive (#6841)",
	async () => {
		const input = fixture();
		chmodSync(input.install, 0o555);
		try {
			await withRelease(input, async (urls, requests) => {
				await assert.rejects(
					updateBinaryInstall({ ...urls, executable: input.executable }),
					/install directory is not writable.*custom install/i,
				);
				assert.deepEqual(requests, ["/releases/latest"]);
				assert.equal(input.readActiveVersion(), "1.0.0");
			});
		} finally {
			chmodSync(input.install, 0o755);
		}
	},
);

const cutPoints = windows
	? [
			[
				"        Move-AtomicItem -LiteralPath $versionStagePath -Destination $versionPath\n        New-Item -ItemType Junction",
				"1.0.0",
			],
			["        New-Item -ItemType Junction -Path $versionJunctionPath", "1.0.0"],
			["        Set-AtomicActiveShim $shimNextPath $shimPath", "1.0.0"],
			["        $transactionCommitted = $true\n        Invoke-AtomicIntercomUpgrade", "1.1.0"],
		]
	: [
			['    mv "$VERSION_STAGE" "$VERSION_PATH" || fail', "1.0.0"],
			[`    ln -s "versions/\${VERSION_PATH##*/}" "$CURRENT_NEXT" || fail`, "1.0.0"],
			['    mv "$MV_NO_FOLLOW" "$CURRENT_NEXT" "$CURRENT_PATH" || fail', "1.0.0"],
			["    INSTALL_COMMITTED=1\n    BIN_PATH=$VERSION_PATH/atomic", "1.1.0"],
		];

test.skipIf(!supported).each(cutPoints)(
	"keeps a complete active launcher when interrupted before %s (#6841)",
	async (cut, activeVersion) => {
		const input = fixture({ interruptBefore: cut });
		await withRelease(input, async (urls) => {
			await assert.rejects(
				updateBinaryInstall({ ...urls, executable: input.executable }),
				windows ? /could not update the release install/i : /could not update the release install.*SIGKILL/i,
			);
			assert.equal(input.readActiveVersion(), activeVersion);
			assert.equal(spawnSyncCollect([input.oldLauncher, "--version"]).stdout.toString().trim(), "1.0.0");
		});
	},
);

test.skipIf(windows)("findBinaryInstall rejects symlinked and dangling atomic.cmd shims on Windows", async () => {
	const root = makeTempDirectory("atomic-win-shim-");
	const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
	try {
		const versionDir = join(root, "versions", "1.0.0");
		const binDir = join(root, "bin");
		mkdirSync(versionDir, { recursive: true });
		mkdirSync(binDir, { recursive: true });
		const executable = join(versionDir, "atomic.exe");
		writeFileSync(executable, "exe");
		symlinkSync(versionDir, join(binDir, "atomic-current"));

		const shimBody = '@echo off\r\n"%~dp0atomic-current\\atomic.exe" %*\r\nexit /b %ERRORLEVEL%\r\n';
		const externalShim = join(root, "external.cmd");
		writeFileSync(externalShim, shimBody);
		const cmdPath = join(binDir, "atomic.cmd");

		Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
		vi.stubEnv("ATOMIC_BIN_DIR", binDir);
		vi.stubEnv("PATH", "");

		writeFileSync(cmdPath, shimBody);
		const regular = await findBinaryInstall(executable);
		assert.equal(regular?.version, "1.0.0");
		assert.equal(regular?.binDir, binDir);

		const { rmSync } = await import("node:fs");
		rmSync(cmdPath);
		symlinkSync(externalShim, cmdPath);
		assert.equal(await findBinaryInstall(executable), undefined, "valid symlink at atomic.cmd must be rejected");

		rmSync(cmdPath);
		symlinkSync(join(root, "missing.cmd"), cmdPath);
		assert.equal(await findBinaryInstall(executable), undefined, "dangling symlink at atomic.cmd must be rejected");
	} finally {
		Object.defineProperty(process, "platform", platformDescriptor);
		vi.unstubAllEnvs();
		removeTempDirectory(root);
	}
});
