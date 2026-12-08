import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	windowsAttachmentScript,
	windowsCreateImageScript,
	windowsMountImageScript,
	windowsPrepareMountPointScript,
	windowsReadOnlyCheckSessionScript,
	windowsReclaimReadOnlyCheckScript,
	windowsSettleNewImageScript,
	windowsUnmountImageScript,
	windowsVerifyMountScript,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import {
	createWindowsStorageStandIn,
	emptyModel,
	imageDisk,
	installPowerShellShim,
	pwshExecutable,
	STAND_IN_SID,
	type WindowsStorageModel,
	type WindowsStorageStandIn,
} from "../helpers/windows-storage-stand-in.ts";

// The Windows scripts run unchanged under PowerShell 7 against a stand-in for the storage commands, elevated or not;
// the elevated Windows tests in snapshot-platform-images run the scripts against Windows itself. The scripts only ever
// run on Windows, so only Windows runs these checks; the stand-in's own checks run on every system that has `pwsh`.
function pwshTest(title: string, body: () => void): void {
	if (pwshExecutable === undefined) describe.skip(`${title} (skipped: PowerShell 7, pwsh, isn't on PATH)`, body);
	else describe(title, body);
}

function windowsScriptTest(title: string, body: () => void): void {
	if (process.platform !== "win32") {
		describe.skip(`${title} (skipped off Windows: Windows runs the same script against the same stand-in)`, body);
	} else pwshTest(title, body);
}

const IMG = "C:\\atomic\\images\\wt.vhdx";
const MP = "C:\\src\\repo";
const MP_SLASH = "C:\\src\\repo\\";
const OUR_VOLUME = "\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\";
const OTHER_VOLUME = "\\\\?\\Volume{22222222-aaaa-bbbb-cccc-000000000002}\\";

const standIns: WindowsStorageStandIn[] = [];

afterEach(() => {
	for (const standIn of standIns.splice(0)) standIn.dispose();
});

function standInWith(change: (model: WindowsStorageModel) => void = () => {}): WindowsStorageStandIn {
	const model = emptyModel();
	change(model);
	const standIn = createWindowsStorageStandIn(model);
	standIns.push(standIn);
	return standIn;
}

/** The model with this worktree's image known (detached) as disk 3, data partition `{P3}`. */
function withImage(model: WindowsStorageModel): void {
	model.images[IMG] = 3;
	model.disks.push(imageDisk(3, IMG, "{P3}", OUR_VOLUME));
}

function lines(stdout: string): string[] {
	return stdout.split(/\r?\n/u).filter((line) => line.length > 0);
}

function accessPaths(standIn: WindowsStorageStandIn, disk: number, partition = 2): string[] {
	const found = standIn.read().disks.find((d) => d.Number === disk);
	return found?.partitions.find((p) => p.PartitionNumber === partition)?.AccessPaths ?? [];
}

/** Five sequential PowerShell 7 starts and state-save loops under load. */
const STAND_IN_SHIM_STOP_TIMEOUT_MS = 120_000;

pwshTest("the stand-in for Windows' storage commands", () => {
	test("keeps its model whole for a reader while its PowerShell saves the model again and again", async () => {
		const standIn = standInWith((model) => {
			// A model large enough that each save takes a while to write.
			model.processes = Array.from({ length: 2_000 }, (_, i) => ({
				ProcessId: 1_000 + i,
				Name: `p${i}.exe`,
				ExecutablePath: `C:\\Windows\\p${i}.exe`,
			}));
		});
		const saving = spawn(
			pwshExecutable!,
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`. '${standIn.preludeFile}'; for ($i = 0; $i -lt 40; $i++) { Save-FakeState (Read-FakeState) }`,
			],
			{ env: { ...process.env, ...standIn.env }, stdio: "ignore" },
		);
		const done = new Promise<number | null>((resolve) => saving.once("exit", resolve));
		let exited = false;
		void done.then(() => {
			exited = true;
		});
		let reads = 0;
		const broken: string[] = [];
		while (!exited) {
			reads += 1;
			try {
				standIn.read();
			} catch (error) {
				broken.push(error instanceof Error ? error.message : String(error));
			}
			await new Promise((resolve) => setImmediate(resolve));
		}
		assert.equal(await done, 0);
		assert.ok(reads > 40, `read the model ${reads} times while it was saved`);
		assert.deepEqual(broken, []);
		assert.equal(standIn.read().processes.length, 2_000);
	}, 120_000);

	test.skipIf(process.platform === "win32")(
		"waits for its PowerShell child to exit before the shim exits on SIGTERM",
		async () => {
			for (let attempt = 0; attempt < 5; attempt++) {
				const standIn = standInWith((model) => {
					model.processes = Array.from({ length: 2_000 }, (_, i) => ({
						ProcessId: 1_000 + i,
						Name: `p${i}.exe`,
						ExecutablePath: `C:\\Windows\\p${i}.exe`,
					}));
				});
				const uninstall = installPowerShellShim(standIn);
				const shimPath = join(standIn.dir, "bin", "powershell.exe");
				const child = spawn(
					shimPath,
					[
						"-NoProfile",
						"-NonInteractive",
						"-Command",
						"Save-FakeState (Read-FakeState); Write-Output ('PID:' + $PID); [Console]::Out.Flush(); while ($true) { Save-FakeState (Read-FakeState) }",
					],
					{ stdio: ["ignore", "pipe", "pipe"] },
				);
				let childSpawned = false;
				let childDone = false;
				child.once("spawn", () => {
					childSpawned = true;
				});
				const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
					child.once("exit", (code, signal) => {
						childDone = true;
						resolve({ code, signal });
					});
					child.on("error", (error: NodeJS.ErrnoException) => {
						if (childSpawned || child.pid !== undefined || error.syscall === "kill") return;
						childDone = true;
						resolve({ code: null, signal: null });
					});
				});
				try {
					const pwshPid = await new Promise<number>((resolve, reject) => {
						let out = "";
						let err = "";
						let settled = false;
						const onData = (chunk: Buffer): void => {
							out += chunk.toString("utf8");
							const match = /^PID:(\d+)$/mu.exec(out);
							if (match && !settled) {
								settled = true;
								child.stdout?.off("data", onData);
								child.off("error", onError);
								child.off("exit", onEarlyExit);
								resolve(Number(match[1]));
							}
						};
						const onError = (error: Error): void => {
							if (settled) return;
							settled = true;
							reject(error);
						};
						const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null): void => {
							if (settled) return;
							settled = true;
							reject(new Error(`shim exited before reporting PID (code=${code}, signal=${signal}): ${err}`));
						};
						child.stdout?.on("data", onData);
						child.stderr?.on("data", (chunk: Buffer) => {
							err += chunk.toString("utf8");
						});
						child.once("error", onError);
						child.once("exit", onEarlyExit);
					});
					assert.ok(pwshPid > 1, `expected child pid > 1, got ${pwshPid}`);
					child.kill("SIGTERM");
					const status = await exited;
					assert.equal(status.code, 1);
					let stillAlive = false;
					try {
						process.kill(pwshPid, 0);
						stillAlive = true;
					} catch (error) {
						const code = (error as NodeJS.ErrnoException).code;
						assert.equal(code, "ESRCH", `expected pwsh pid ${pwshPid} to be reaped, got ${code}`);
					}
					assert.equal(
						stillAlive,
						false,
						`pwsh pid ${pwshPid} was still alive after shim exited (attempt ${attempt + 1})`,
					);
					standIn.dispose();
					assert.equal(existsSync(standIn.dir), false);
				} finally {
					if (!childDone && child.exitCode === null && child.signalCode === null) {
						child.kill("SIGTERM");
						await exited;
					}
					uninstall();
				}
			}
		},
		STAND_IN_SHIM_STOP_TIMEOUT_MS,
	);
});

windowsScriptTest("the Windows script that creates a worktree image", () => {
	/** A stand-in, the image path asked for, and the new name the image is made under first. */
	function creation(change: (model: WindowsStorageModel, staged: string) => void = () => {}) {
		const standIn = standInWith();
		const image = join(standIn.dir, "wt.vhdx");
		const staged = join(standIn.dir, ".atomic-new-image-1-test.vhdx");
		standIn.update((model) => change(model, staged));
		return {
			standIn,
			image,
			staged,
			run: (size = 1024) => standIn.run(windowsCreateImageScript(image, size, staged)),
		};
	}
	const writes = ["Set-Disk", "Initialize-Disk", "New-Partition", "Format-Volume"];

	test("stops with NOTADMIN and exit 9 before touching anything when it doesn't run elevated", () => {
		const standIn = standInWith((model) => {
			model.admin = false;
		});
		const res = standIn.run(windowsCreateImageScript(IMG, 1024, `${IMG}.new`));
		assert.equal(res.exitCode, 9);
		assert.deepEqual(lines(res.stdout), ["NOTADMIN"]);
		assert.deepEqual(standIn.calls(), []);
	});

	test("asks diskpart only for a new file, sets up the disk Windows shows for that file (GPT, one NTFS partition), and leaves it detached for the caller to put in place", () => {
		const { standIn, image, staged, run } = creation();
		const res = run(100 * 1024 * 1024 + 1);
		assert.equal(res.exitCode, 0, res.stderr);
		assert.deepEqual(standIn.callsTo("diskpart.exe"), [
			[`create vdisk file="${staged}" maximum=101 type=expandable`],
		]);
		const disk = String(standIn.read().images[staged]);
		assert.deepEqual(
			standIn
				.calls()
				.filter(([name]) => !["Get-DiskImage", "diskpart.exe", "Add-Type"].includes(name ?? ""))
				.map((call) => call.join(" ")),
			[
				`Mount-DiskImage ${staged} Access=ReadWrite`,
				`Initialize-Disk ${disk} ${staged} GPT`,
				`New-Partition ${disk} ${staged}`,
				`Format-Volume ${disk} 1 NTFS AtomicWorktree`,
				`Dismount-DiskImage ${staged}`,
			],
		);
		assert.ok(existsSync(staged), "the new image stays under its new name");
		assert.equal(existsSync(image), false, "the script never writes the path asked for");
		assert.equal(existsSync(`${staged}.diskpart`), false, "diskpart's command file is removed");
	});

	test("never asks for an image smaller than 16 MiB", () => {
		const { standIn, run } = creation();
		run(1);
		const [[script = ""] = []] = standIn.callsTo("diskpart.exe");
		assert.match(script, / maximum=16 type=expandable$/u);
	});

	test("detaches an image already at the path asked for only once the new one is set up, and leaves it for the caller to replace", () => {
		const { standIn, image, run } = creation();
		writeFileSync(image, "left over");
		standIn.update((model) => {
			model.images[image] = 9;
			model.attached.push(image);
		});
		const res = run();
		assert.equal(res.exitCode, 0, res.stderr);
		assert.equal(readFileSync(image, "utf8"), "left over");
		assert.deepEqual(standIn.read().attached, [], "the old image is detached");
		const order = standIn.calls().map((call) => call.join(" "));
		assert.ok(
			order.indexOf(`Dismount-DiskImage ${image}`) > order.findIndex((call) => call.startsWith("Format-Volume")),
		);
	});

	for (const [why, change] of [
		[
			"Windows can't tell whether it is attached",
			// The file at the path is no disk image Windows knows: it can't say whether it is attached.
			() => {},
		],
		[
			"Windows answers with no record for it",
			(model: WindowsStorageModel, image: string) => {
				model.images[image] = 9;
				model.diskImageSilent.push(image);
			},
		],
		[
			"Windows answers with a record that doesn't say whether it is attached",
			(model: WindowsStorageModel, image: string) => {
				model.images[image] = 9;
				model.diskImageWithoutAttached.push(image);
			},
		],
		[
			"it stays attached after the detach",
			(model: WindowsStorageModel, image: string) => {
				model.images[image] = 9;
				model.attached.push(image);
				model.stuckAttached.push(image);
			},
		],
	] as const) {
		test(`leaves an image already at the path asked for in place when ${why}, and says nothing was replaced`, () => {
			const { standIn, image, run } = creation();
			writeFileSync(image, "left over");
			standIn.update((model) => change(model, image));
			const res = run();
			assert.notEqual(res.exitCode, 0);
			assert.ok(res.stderr.includes("nothing was replaced"), res.stderr);
			assert.equal(readFileSync(image, "utf8"), "left over");
		});
	}

	test("refuses when diskpart's command file is already there, running nothing and leaving that file alone", () => {
		const { standIn, staged, run } = creation();
		writeFileSync(`${staged}.diskpart`, "someone's commands");
		const res = run();
		assert.notEqual(res.exitCode, 0);
		assert.deepEqual(standIn.callsTo("diskpart.exe"), []);
		assert.equal(readFileSync(`${staged}.diskpart`, "utf8"), "someone's commands");
	});

	test("refuses to make the image under a name a file already has, running nothing", () => {
		const { standIn, staged, run } = creation();
		writeFileSync(staged, "someone's file");
		const res = run();
		assert.equal(res.exitCode, 8);
		assert.ok(res.stderr.includes(`A file is already at the new image path ${staged}`), res.stderr);
		assert.deepEqual(standIn.callsTo("diskpart.exe"), []);
		assert.equal(readFileSync(staged, "utf8"), "someone's file");
	});

	test("never touches a disk another program attaches while the image is set up", () => {
		const other = "D:\\images\\other.vhdx";
		const { standIn, run } = creation((model) => {
			model.images[other] = 2;
			model.disks.push({
				Number: 2,
				Guid: "{D2}",
				Location: other,
				IsOffline: false,
				partitions: [],
				PartitionStyle: "RAW",
			});
			model.alsoAttachedOnMount = [other];
		});
		const res = run();
		assert.equal(res.exitCode, 0, res.stderr);
		const writeCalls = standIn.calls().filter(([name]) => writes.includes(name ?? ""));
		assert.equal(writeCalls.length, 3);
		for (const [, number] of writeCalls) assert.notEqual(number, "2", writeCalls.join(" / "));
		assert.deepEqual(standIn.read().disks.find((d) => d.Number === 2)?.partitions, []);
	});

	test("sets up its own disk when Windows names the file differently, telling it by its identity, not its name", () => {
		const { standIn, run } = creation((model, staged) => {
			model.images[staged] = 7;
			model.disks.push({
				Number: 7,
				Guid: "{D7}",
				Location: `${staged}.alias`,
				IsOffline: false,
				partitions: [],
				PartitionStyle: "RAW",
			});
			model.fileIds[`${staged}.alias`] = `id:${staged}`;
		});
		writeFileSync(`${standIn.dir}/.atomic-new-image-1-test.vhdx.alias`, "");
		const res = run();
		assert.equal(res.exitCode, 0, res.stderr);
		assert.equal(standIn.callsTo("Initialize-Disk").length, 1);
	});

	for (const [why, setUp, says] of [
		[
			"Windows shows another image's disk for it",
			(model: WindowsStorageModel, staged: string) => {
				model.images[staged] = 7;
				model.disks.push({
					Number: 7,
					Guid: "{D7}",
					Location: "/elsewhere/other.vhdx",
					IsOffline: false,
					partitions: [],
					PartitionStyle: "RAW",
				});
			},
			"the disk of /elsewhere/other.vhdx",
		],
		[
			"the file behind the disk Windows shows is another file at its name",
			(model: WindowsStorageModel, staged: string) => {
				model.images[staged] = 7;
				model.disks.push({
					Number: 7,
					Guid: "{D7}",
					Location: staged,
					IsOffline: false,
					partitions: [],
					PartitionStyle: "RAW",
				});
				model.fileIdsOnMount[staged] = "id:replaced";
			},
			`the disk of ${"STAGED"}`,
		],
		[
			"Windows shows no disk for it",
			(model: WindowsStorageModel, staged: string) => {
				model.images[staged] = 7;
			},
			"no disk",
		],
		[
			"its disk already holds partitions",
			(model: WindowsStorageModel, staged: string) => {
				model.images[staged] = 7;
				model.disks.push(imageDisk(7, staged, "{P7}", OUR_VOLUME));
			},
			"is not empty (GPT)",
		],
	] as const) {
		test(`refuses when ${why}, writing to no disk and leaving the path asked for alone`, () => {
			const { standIn, image, staged, run } = creation(setUp);
			const res = run();
			assert.notEqual(res.exitCode, 0);
			assert.ok(res.stderr.includes(says.replace("STAGED", staged)), res.stderr);
			assert.ok(res.stderr.includes("nothing was written to any disk"), res.stderr);
			const names = standIn.calls().map(([name]) => name);
			for (const write of writes) assert.ok(!names.includes(write), `${write} ran: ${names.join(", ")}`);
			assert.equal(existsSync(image), false);
		});
	}

	test("a diskpart failure stops the script with diskpart's exit code and last words, and its command file is removed", () => {
		const { standIn, staged, run } = creation((model) => {
			model.diskpartExit = 2;
			model.diskpartOutput = "  Virtual Disk Service error: the file exists.  ";
		});
		const res = run();
		assert.notEqual(res.exitCode, 0);
		assert.match(res.stderr, /diskpart failed \(exit 2\): Virtual Disk Service error: the file exists\./u);
		assert.equal(standIn.callsTo("diskpart.exe").length, 1, "a failure for any other reason is not tried again");
		assert.equal(existsSync(`${staged}.diskpart`), false, "the diskpart command file is deleted");
		assert.deepEqual(standIn.callsTo("Mount-DiskImage"), []);
	});

	const banner = [
		"",
		"Microsoft DiskPart version 10.0.20348.1",
		"",
		"Copyright (C) Microsoft Corporation.",
		"On computer: WIN-1",
		"",
	];
	/** What diskpart prints when another program changed the machine's disks while it started (0x8004240B). */
	const disksChanged = {
		exit: -2147212277,
		output: [...banner, "DiskPart encountered an error starting the disk management services.", ""].join("\r\n"),
	};

	test("diskpart that couldn't start because another program changed the machine's disks runs again 15 s later, touching nothing in between", () => {
		const { standIn, run } = creation((model) => {
			model.diskpartQueue = [disksChanged];
		});
		const res = run();
		assert.equal(res.exitCode, 0, res.stderr);
		const order = standIn.calls().map((call) => call.join(" "));
		const runs = order.flatMap((call, i) => (call.startsWith("diskpart.exe") ? [i] : []));
		assert.equal(runs.length, 2);
		assert.deepEqual(order.slice(runs[0]! + 1, runs[1]), ["Start-Sleep 15"]);
	});

	for (const [exit, said] of [
		[-2147212277, ["Virtual Disk Service error:", "The object has been deleted."]],
		[-2147024809, ["Virtual Disk Service error:", "The parameter is incorrect."]],
		[
			-2147024809,
			[
				"DiskPart successfully attached the virtual disk file.",
				"There is no disk selected to convert.",
				"Select a disk and try again.",
			],
		],
	] as const) {
		test(`diskpart failing with exit ${exit} and "${said.at(-1)}" is not run again, and the error names its last two lines`, () => {
			const { standIn, run } = creation((model) => {
				model.diskpartQueue = [
					{ exit, output: [...banner, ...said, ""].join("\r\n") },
					{ exit: 0, output: "" },
				];
			});
			const res = run();
			assert.notEqual(res.exitCode, 0);
			assert.equal(standIn.callsTo("diskpart.exe").length, 1);
			assert.ok(res.stderr.includes(`diskpart failed (exit ${exit}): ${said.slice(-2).join(" ")}`), res.stderr);
		});
	}

	test("diskpart that keeps failing because the machine's disks change gives up after three runs, naming what it said last", () => {
		const { standIn, run } = creation((model) => {
			model.diskpartQueue = [disksChanged, disksChanged, disksChanged, { exit: 0, output: "" }];
		});
		const res = run();
		assert.notEqual(res.exitCode, 0);
		assert.equal(standIn.callsTo("diskpart.exe").length, 3);
		assert.match(
			res.stderr,
			/diskpart failed \(exit -2147212277\): On computer: WIN-1 DiskPart encountered an error starting the disk management services\./u,
		);
	});
});

windowsScriptTest("the Windows script that settles a stopped image creation", () => {
	const staged = "/never/made/.atomic-new-image-1-test.vhdx";
	test("answers GONE, touching nothing, when no file was made", () => {
		const standIn = standInWith();
		const res = standIn.run(windowsSettleNewImageScript(staged));
		assert.deepEqual(lines(res.stdout), ["GONE"]);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), []);
	});

	for (const [state, change] of [
		["DETACHED", () => {}],
		["ATTACHED", (model: WindowsStorageModel, image: string) => model.stuckAttached.push(image)],
	] as const) {
		test(`detaches the staged image Windows shows attached and answers ${state}`, () => {
			const standIn = standInWith();
			const image = join(standIn.dir, ".atomic-new-image-1-test.vhdx");
			writeFileSync(image, "new image");
			standIn.update((model) => {
				model.images[image] = 5;
				model.attached.push(image);
				change(model, image);
			});
			const res = standIn.run(windowsSettleNewImageScript(image));
			assert.deepEqual(lines(res.stdout), [state]);
			assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[image]]);
		});
	}

	for (const [answer, knob] of [
		["no record", "diskImageSilent"],
		["a record that doesn't say whether it is attached", "diskImageWithoutAttached"],
	] as const) {
		test(`answers UNKNOWN, detaching nothing, when Windows answers with ${answer} for the staged image`, () => {
			const standIn = standInWith();
			const image = join(standIn.dir, ".atomic-new-image-1-test.vhdx");
			writeFileSync(image, "new image");
			standIn.update((model) => {
				model.images[image] = 5;
				model.attached.push(image);
				model[knob].push(image);
			});
			const res = standIn.run(windowsSettleNewImageScript(image));
			assert.deepEqual(lines(res.stdout), ["UNKNOWN"]);
			assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), []);
		});
	}

	test("answers UNKNOWN when Windows can't tell whether the staged image is attached", () => {
		const standIn = standInWith((model) => {
			model.fail["Get-DiskImage"] = "The disk image service didn't answer.";
		});
		const image = join(standIn.dir, ".atomic-new-image-1-test.vhdx");
		writeFileSync(image, "new image");
		const res = standIn.run(windowsSettleNewImageScript(image));
		assert.deepEqual(lines(res.stdout), ["UNKNOWN"]);
	});
});

windowsScriptTest("the Windows script that detaches a worktree image", () => {
	test("does nothing when the image file doesn't exist yet", () => {
		const standIn = standInWith();
		const res = standIn.run(windowsUnmountImageScript(join(standIn.dir, "missing.vhdx"), MP));
		assert.equal(res.exitCode, 0, res.stderr);
		assert.deepEqual(standIn.calls(), []);
	});

	test("does nothing when the image isn't attached", () => {
		const standIn = standInWith();
		const image = join(standIn.dir, "wt.vhdx");
		writeFileSync(image, "");
		standIn.update((model) => {
			model.images[image] = 3;
			model.disks.push(imageDisk(3, image, "{P3}", OUR_VOLUME));
		});
		const res = standIn.run(windowsUnmountImageScript(image, MP));
		assert.equal(res.exitCode, 0, res.stderr);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), []);
	});

	function attachedAtFolder(change: (model: WindowsStorageModel, image: string) => void = () => {}) {
		const standIn = standInWith();
		const image = join(standIn.dir, "wt.vhdx");
		writeFileSync(image, "");
		standIn.update((model) => {
			model.images[image] = 3;
			const disk = imageDisk(3, image, "{P3}", OUR_VOLUME);
			disk.partitions[1]?.AccessPaths.push(MP_SLASH, "C:\\elsewhere\\");
			model.disks.push(disk);
			model.attached.push(image);
			change(model, image);
		});
		return { standIn, image };
	}

	test("locks the volume, removes only this folder's path and detaches, then releases the lock", () => {
		const { standIn, image } = attachedAtFolder();
		const res = standIn.run(windowsUnmountImageScript(image, MP));
		assert.equal(res.exitCode, 0, res.stderr);
		assert.deepEqual(standIn.callsTo("AtomicWorktreeVolume.LockAndDismount"), [[OUR_VOLUME.slice(0, -1)]]);
		assert.deepEqual(standIn.callsTo("Remove-PartitionAccessPath"), [["3", "2", MP_SLASH]]);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[image]]);
		const order = standIn.calls().map(([name]) => name);
		assert.ok(order.indexOf("Dismount-DiskImage") < order.indexOf("FakeVolumeLock.Dispose"));
		assert.deepEqual(standIn.read().attached, []);
	});

	test("treats a folder given with its trailing backslash the same", () => {
		const { standIn, image } = attachedAtFolder();
		const res = standIn.run(windowsUnmountImageScript(image, MP_SLASH));
		assert.equal(res.exitCode, 0, res.stderr);
		assert.deepEqual(standIn.callsTo("Remove-PartitionAccessPath"), [["3", "2", MP_SLASH]]);
	});

	test("refuses with exit 3 and the programs found, detaching nothing, when the volume stays in use after three tries", () => {
		const { standIn, image } = attachedAtFolder((model) => {
			model.lockFailures[OUR_VOLUME.slice(0, -1)] = 3;
			model.processes = [
				{ ProcessId: 41, Name: "node.exe", ExecutablePath: "C:\\SRC\\REPO\\node_modules\\.bin\\node.exe" },
				{ ProcessId: 42, Name: "code.exe", ExecutablePath: "C:\\Program Files\\Code\\code.exe" },
				{ ProcessId: 43, Name: "nopath.exe", ExecutablePath: "" },
			];
			model.holders = ["7\tsearchindexer.exe", "41\tnode.exe"];
		});
		const res = standIn.run(windowsUnmountImageScript(image, MP));
		assert.equal(res.exitCode, 3);
		assert.deepEqual(lines(res.stdout), ["HOLDER\t41\tnode.exe", "HOLDER\t7\tsearchindexer.exe"]);
		assert.equal(standIn.callsTo("AtomicWorktreeVolume.LockAndDismount").length, 3);
		assert.deepEqual(standIn.callsTo("AtomicWorktreeVolume.RecentFiles"), [[MP, "1000"]]);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), []);
		assert.deepEqual(standIn.read().attached, [image]);
	});

	test("detaches when the volume locks on a later try", () => {
		const { standIn, image } = attachedAtFolder((model) => {
			model.lockFailures[OUR_VOLUME.slice(0, -1)] = 2;
		});
		const res = standIn.run(windowsUnmountImageScript(image, MP));
		assert.equal(res.exitCode, 0, res.stderr);
		assert.equal(standIn.callsTo("AtomicWorktreeVolume.LockAndDismount").length, 3);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[image]]);
	});

	test("with force, tries the lock once, names the programs and detaches anyway", () => {
		const { standIn, image } = attachedAtFolder((model) => {
			model.lockFailures[OUR_VOLUME.slice(0, -1)] = 1;
			model.holders = ["7\tsearchindexer.exe"];
		});
		const res = standIn.run(windowsUnmountImageScript(image, MP, { force: true }));
		assert.equal(res.exitCode, 0, res.stderr);
		assert.deepEqual(lines(res.stdout), ["HOLDER\t7\tsearchindexer.exe"]);
		assert.equal(standIn.callsTo("AtomicWorktreeVolume.LockAndDismount").length, 1);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[image]]);
	});

	test("reports IMAGE_IN_USE with exit 9 and who holds the file when another program opened the image during the detach", () => {
		const { standIn, image } = attachedAtFolder((model) => {
			model.fail["Dismount-DiskImage"] =
				"The process cannot access the file because it is being used by another process.";
			model.failId["Dismount-DiskImage"] = "HRESULT 0x80070020";
			model.holders = ["88\tbackup.exe"];
		});
		const res = standIn.run(windowsUnmountImageScript(image, MP));
		assert.equal(res.exitCode, 9);
		assert.deepEqual(lines(res.stdout), ["IMAGE_IN_USE", "HOLDER\t88\tbackup.exe"]);
		assert.deepEqual(standIn.callsTo("AtomicWorktreeVolume.Holders"), [[image]]);
		assert.ok(standIn.callsTo("FakeVolumeLock.Dispose").length > 0, "the volume lock is released");
	});

	test("any other failure of the detach stops the script with that error", () => {
		const { standIn, image } = attachedAtFolder((model) => {
			model.fail["Dismount-DiskImage"] = "The device is not ready.";
		});
		const res = standIn.run(windowsUnmountImageScript(image, MP));
		assert.notEqual(res.exitCode, 0);
		assert.notEqual(res.exitCode, 9);
		assert.match(res.stderr, /The device is not ready\./u);
		assert.doesNotMatch(res.stdout, /IMAGE_IN_USE/u);
	});

	test("fails when the image is still attached after the detach reported success", () => {
		const { standIn, image } = attachedAtFolder((model, img) => {
			model.stuckAttached.push(img);
		});
		const res = standIn.run(windowsUnmountImageScript(image, MP));
		assert.notEqual(res.exitCode, 0);
		assert.match(res.stderr, /The image is still attached after Dismount-DiskImage: /u);
	});

	test("locks and disposes every volume when the image holds more than one partition", () => {
		const { standIn, image } = attachedAtFolder((model) => {
			model.disks[0]?.partitions.push({
				PartitionNumber: 3,
				Type: "Basic",
				Size: 64 * 1024 * 1024,
				Guid: "{P3B}",
				AccessPaths: [OTHER_VOLUME],
			});
		});
		const res = standIn.run(windowsUnmountImageScript(image, MP));
		assert.equal(res.exitCode, 0, res.stderr + res.stdout);
		assert.deepEqual(standIn.callsTo("AtomicWorktreeVolume.LockAndDismount"), [
			[OUR_VOLUME.slice(0, -1)],
			[OTHER_VOLUME.slice(0, -1)],
		]);
		assert.deepEqual(standIn.callsTo("FakeVolumeLock.Dispose"), [
			[OUR_VOLUME.slice(0, -1)],
			[OTHER_VOLUME.slice(0, -1)],
		]);
		assert.deepEqual(standIn.read().attached, []);
	});
});

windowsScriptTest("the Windows script that prepares a mount folder", () => {
	test("creates the folder when it doesn't exist", () => {
		const standIn = standInWith();
		const folder = join(standIn.dir, "repo");
		const res = standIn.run(windowsPrepareMountPointScript(folder));
		assert.equal(res.exitCode, 0, res.stderr);
		assert.equal(existsSync(folder), true);
		assert.deepEqual(standIn.callsTo("Add-Type"), [["AtomicMountPoint"]]);
		assert.deepEqual(standIn.callsTo("AtomicMountPoint.Remove"), []);
	});

	test("refuses a link that isn't a volume mount point with LINK and exit 8, and doesn't remove it", () => {
		const standIn = standInWith();
		const folder = join(standIn.dir, "repo");
		symlinkSync(standIn.dir, folder);
		standIn.update((model) => {
			model.staleMountPoints[`${folder}\\`] = "\\??\\C:\\somewhere\\else";
		});
		const res = standIn.run(windowsPrepareMountPointScript(folder));
		assert.equal(res.exitCode, 8);
		assert.deepEqual(lines(res.stdout), ["LINK\t\\??\\C:\\somewhere\\else"]);
		assert.deepEqual(standIn.callsTo("AtomicMountPoint.Remove"), []);
	});

	test("removes a volume mount point whose volume is gone and says so", () => {
		const standIn = standInWith();
		const folder = join(standIn.dir, "repo");
		symlinkSync(join(standIn.dir, "gone"), folder);
		const target = "\\??\\Volume{33333333-aaaa-bbbb-cccc-000000000003}\\";
		standIn.update((model) => {
			model.staleMountPoints[`${folder}\\`] = target;
		});
		const res = standIn.run(windowsPrepareMountPointScript(folder));
		assert.deepEqual(lines(res.stdout), [`REMOVED\t${target}`]);
		assert.deepEqual(standIn.callsTo("AtomicMountPoint.Remove"), [[`${folder}\\`]]);
	});

	test("fails when a mount point of a missing volume can't be removed", () => {
		const standIn = standInWith();
		const folder = join(standIn.dir, "repo");
		symlinkSync(join(standIn.dir, "gone"), folder);
		standIn.update((model) => {
			model.staleMountPoints[`${folder}\\`] = "\\??\\Volume{33333333-aaaa-bbbb-cccc-000000000003}\\";
			model.fail["AtomicMountPoint.Remove"] = "refused";
		});
		const res = standIn.run(windowsPrepareMountPointScript(folder));
		assert.notEqual(res.exitCode, 0);
		assert.match(res.stderr, /Could not remove the mount point of a missing volume at /u);
	});

	test("keeps a volume mount point whose volume is present", () => {
		const standIn = standInWith();
		const folder = join(standIn.dir, "repo");
		symlinkSync(standIn.dir, folder);
		standIn.update((model) => {
			model.staleMountPoints[`${folder}\\`] = "\\??\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\";
			const disk = imageDisk(9, "", "{P9}", OUR_VOLUME);
			disk.partitions[1]?.AccessPaths.push(`${folder}\\`);
			model.disks.push(disk);
		});
		const res = standIn.run(windowsPrepareMountPointScript(folder));
		assert.equal(res.exitCode, 0, res.stderr);
		assert.deepEqual(lines(res.stdout), []);
		assert.deepEqual(standIn.callsTo("AtomicMountPoint.Remove"), []);
	});
});

windowsScriptTest("the Windows script that attaches a worktree image at its folder", () => {
	const expected = { diskGuid: "D3", partitionGuids: ["P3"] };

	test("stops with NOTADMIN and exit 9 before attaching when it doesn't run elevated", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.admin = false;
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.equal(res.exitCode, 9);
		assert.deepEqual(lines(res.stdout), ["NOTADMIN"]);
		assert.deepEqual(standIn.callsTo("Mount-DiskImage"), []);
	});

	test("gives the image file its access list, attaches it without a drive letter and shows its data partition at the folder", () => {
		const standIn = standInWith(withImage);
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.equal(res.exitCode, 0, res.stderr + res.stdout);
		const [icacls = [], ...more] = standIn.callsTo("icacls.exe");
		assert.deepEqual(more, []);
		assert.deepEqual(icacls.slice(0, 5), [IMG, "/inheritance:r", "/grant:r", "*S-1-5-18:(F)", "*S-1-5-32-544:(F)"]);
		assert.equal(icacls.length, 6);
		assert.equal(icacls[5], `*${STAND_IN_SID}:(M)`);
		assert.deepEqual(standIn.callsTo("Mount-DiskImage"), [[IMG, "Access=ReadWrite"]]);
		assert.deepEqual(standIn.callsTo("Add-PartitionAccessPath"), [["3", "2", MP_SLASH]]);
		assert.deepEqual(standIn.read().attached, [IMG]);
		assert.deepEqual(accessPaths(standIn, 3), [OUR_VOLUME, MP_SLASH]);
	});

	test("refuses with CLASH and exit 5, attaching nothing, when an attached disk already carries this image's disk identity", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.disks.push({ ...imageDisk(5, "D:\\copies\\twin.vhdx", "{P5}", OTHER_VOLUME), Guid: "{d3}" });
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.equal(res.exitCode, 5);
		assert.deepEqual(lines(res.stdout), ["CLASH\tD:\\copies\\twin.vhdx"]);
		assert.deepEqual(standIn.callsTo("Mount-DiskImage"), []);
		assert.deepEqual(standIn.callsTo("icacls.exe"), []);
	});

	test("refuses with CLASH when another disk carries one of this image's partition identities", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.disks.push(imageDisk(5, "D:\\copies\\twin.vhdx", "{p3}", OTHER_VOLUME));
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.equal(res.exitCode, 5);
		assert.deepEqual(lines(res.stdout), ["CLASH\tD:\\copies\\twin.vhdx"]);
		assert.deepEqual(standIn.callsTo("Mount-DiskImage"), []);
	});

	test("without a known identity, attaches without looking for clashes before attaching", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.disks.push({ ...imageDisk(5, "D:\\copies\\other.vhdx", "{P5}", OTHER_VOLUME), Guid: "{}" });
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP));
		assert.equal(res.exitCode, 0, res.stderr + res.stdout);
		assert.deepEqual(standIn.callsTo("Mount-DiskImage"), [[IMG, "Access=ReadWrite"]]);
	});

	test("stops without attaching when icacls can't set the access list", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.icaclsExit = 5;
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.notEqual(res.exitCode, 0);
		assert.match(
			res.stderr,
			/icacls could not set the access list of C:\\atomic\\images\\wt\.vhdx: Access is denied\./u,
		);
		assert.deepEqual(standIn.callsTo("Mount-DiskImage"), []);
	});

	test("brings an offline disk online", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			const disk = model.disks[0];
			if (disk) disk.IsOffline = true;
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.equal(res.exitCode, 0, res.stderr + res.stdout);
		assert.deepEqual(standIn.callsTo("Set-Disk"), [["3", "IsOffline=False"]]);
	});

	test("leaves an online disk as it is", () => {
		const standIn = standInWith(withImage);
		standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.deepEqual(standIn.callsTo("Set-Disk"), []);
	});

	test("shows the last basic partition when there are several", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.disks[0]?.partitions.push({
				PartitionNumber: 3,
				Guid: "{P3b}",
				Type: "Basic",
				Size: 1024,
				AccessPaths: [OTHER_VOLUME],
			});
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, { diskGuid: "D3", partitionGuids: ["P3", "P3b"] }));
		assert.equal(res.exitCode, 0, res.stderr + res.stdout);
		assert.deepEqual(standIn.callsTo("Add-PartitionAccessPath"), [["3", "3", MP_SLASH]]);
	});

	test("without a basic partition, shows the first non-reserved partition that has a size", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			const disk = model.disks[0];
			if (!disk) return;
			disk.partitions = [
				{ PartitionNumber: 1, Guid: "{R3}", Type: "Reserved", Size: 1024, AccessPaths: [] },
				{ PartitionNumber: 2, Guid: "{E3}", Type: "IFS", Size: 0, AccessPaths: [] },
				{ PartitionNumber: 3, Guid: "{P3}", Type: "IFS", Size: 2048, AccessPaths: [OUR_VOLUME] },
				{ PartitionNumber: 4, Guid: "{Q3}", Type: "IFS", Size: 2048, AccessPaths: [OTHER_VOLUME] },
			];
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.equal(res.exitCode, 0, res.stderr + res.stdout);
		assert.deepEqual(standIn.callsTo("Add-PartitionAccessPath"), [["3", "3", MP_SLASH]]);
	});

	test("fails and detaches what it attached when the image has no data partition", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			const disk = model.disks[0];
			if (disk)
				disk.partitions = [{ PartitionNumber: 1, Guid: "{R3}", Type: "Reserved", Size: 1024, AccessPaths: [] }];
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.notEqual(res.exitCode, 0);
		assert.match(res.stderr, /No data partition found in VHDX/u);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[IMG]]);
		assert.deepEqual(standIn.read().attached, []);
	});

	test("refuses with IDENTITY and exit 6, and detaches, when Windows shows a partition the image file doesn't hold", () => {
		const standIn = standInWith(withImage);
		const res = standIn.run(windowsMountImageScript(IMG, MP, { diskGuid: "D3", partitionGuids: ["P9"] }));
		assert.equal(res.exitCode, 6);
		assert.deepEqual(lines(res.stdout), ["IDENTITY\t{P3}"]);
		assert.deepEqual(standIn.callsTo("Add-PartitionAccessPath"), []);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[IMG]]);
	});

	test("refuses with CLASH and detaches when, once attached, another disk shows the same partition", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.disks.push(imageDisk(5, "D:\\copies\\twin.vhdx", "{P3}", OTHER_VOLUME));
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP));
		assert.equal(res.exitCode, 5);
		assert.deepEqual(lines(res.stdout), ["CLASH\tD:\\copies\\twin.vhdx"]);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[IMG]]);
	});

	test("fails and detaches when Windows gave the volume no volume name", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			const part = model.disks[0]?.partitions[1];
			if (part) part.AccessPaths = [];
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.notEqual(res.exitCode, 0);
		assert.match(res.stderr, /Windows gave the worktree volume no volume name: C:\\atomic\\images\\wt\.vhdx/u);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[IMG]]);
	});

	test("leaves another folder of this volume intact for the caller's ownership check, and adds the target folder", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.disks[0]?.partitions[1]?.AccessPaths.push("C:\\old\\repo\\");
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.equal(res.exitCode, 0, res.stderr + res.stdout);
		assert.deepEqual(standIn.callsTo("Remove-PartitionAccessPath"), []);
		assert.deepEqual(accessPaths(standIn, 3), [OUR_VOLUME, "C:\\old\\repo\\", MP_SLASH]);
	});

	test("doesn't add the folder again when the volume already shows there", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.disks[0]?.partitions[1]?.AccessPaths.push("c:\\src\\repo");
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.equal(res.exitCode, 0, res.stderr + res.stdout);
		assert.deepEqual(standIn.callsTo("Add-PartitionAccessPath"), []);
		assert.deepEqual(standIn.callsTo("Remove-PartitionAccessPath"), []);
	});

	test("takes the folder back from another volume that is also mounted elsewhere", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			const other = imageDisk(7, "D:\\other.vhdx", "{P7}", OTHER_VOLUME);
			other.partitions[1]?.AccessPaths.push(MP_SLASH, "D:\\other\\mount\\");
			model.disks.push(other);
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.equal(res.exitCode, 0, res.stderr + res.stdout);
		assert.deepEqual(standIn.callsTo("Remove-PartitionAccessPath"), [["7", "2", MP_SLASH]]);
		assert.deepEqual(accessPaths(standIn, 7), [OTHER_VOLUME, "D:\\other\\mount\\"]);
		assert.deepEqual(accessPaths(standIn, 3), [OUR_VOLUME, MP_SLASH]);
	});

	test("refuses with FOREIGN and exit 7, and detaches, when the folder shows another volume mounted nowhere else", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			const other = imageDisk(7, "D:\\other.vhdx", "{P7}", OTHER_VOLUME);
			other.partitions[1]?.AccessPaths.push(MP_SLASH);
			model.disks.push(other);
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.equal(res.exitCode, 7);
		assert.deepEqual(lines(res.stdout), ["FOREIGN\tD:\\other.vhdx"]);
		assert.deepEqual(standIn.callsTo("Remove-PartitionAccessPath"), []);
		assert.deepEqual(standIn.callsTo("Add-PartitionAccessPath"), []);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[IMG]]);
		assert.deepEqual(accessPaths(standIn, 7), [OTHER_VOLUME, MP_SLASH]);
	});

	test("removes the folder it added and detaches when the folder still shows another volume after adding it", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.shadowedAfterAdd[MP_SLASH] = OTHER_VOLUME;
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, expected));
		assert.equal(res.exitCode, 7);
		assert.deepEqual(lines(res.stdout), [`FOREIGN\t${OTHER_VOLUME}`]);
		assert.deepEqual(standIn.callsTo("Remove-PartitionAccessPath"), [["3", "2", MP_SLASH]]);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[IMG]]);
	});

	test("an image attached already is used as it is: no clash check, no access list, no attach, and never detached on failure", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.attached.push(IMG);
			model.disks.push({ ...imageDisk(5, "D:\\copies\\twin.vhdx", "{P5}", OTHER_VOLUME), Guid: "{D3}" });
		});
		const res = standIn.run(windowsMountImageScript(IMG, MP, { diskGuid: "D3", partitionGuids: ["P9"] }));
		assert.equal(res.exitCode, 6);
		assert.deepEqual(standIn.callsTo("icacls.exe"), []);
		assert.deepEqual(standIn.callsTo("Mount-DiskImage"), []);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), []);
		assert.deepEqual(standIn.read().attached, [IMG]);
	});
});

windowsScriptTest("the Windows session that attaches a worktree image read-only for a check", () => {
	const FOLDER = "C:\\atomic\\check\\ro";
	/** The session's input for a check at `FOLDER`: the folder (Base64 of its UTF-8 bytes), then `next` lines. */
	const input = (...next: string[]) => [Buffer.from(FOLDER, "utf8").toString("base64"), ...next, ""].join("\n");
	const runSession = (standIn: WindowsStorageStandIn, stdin: string) =>
		standIn.run(windowsReadOnlyCheckSessionScript(), { ATOMIC_CHECK_IMAGE: IMG }, stdin);

	test("attaches read-only without a drive letter, shows the data partition at the folder, and detaches when told", () => {
		const standIn = standInWith(withImage);
		const res = runSession(standIn, input("detach"));
		assert.equal(res.exitCode, 0, res.stderr);
		assert.deepEqual(lines(res.stdout), ["ATOMIC_CHECK_READY", "ATOMIC_CHECK_ATTACHED", "ATOMIC_CHECK_DETACHED"]);
		assert.deepEqual(standIn.callsTo("Mount-DiskImage"), [[IMG, "Access=ReadOnly"]]);
		assert.deepEqual(standIn.callsTo("Add-PartitionAccessPath"), [["3", "2", `${FOLDER}\\`]]);
		assert.deepEqual(standIn.callsTo("Remove-PartitionAccessPath"), [["3", "2", `${FOLDER}\\`]]);
		assert.deepEqual(standIn.callsTo("Set-Disk"), [], "it never asks Windows to change the disk");
		assert.deepEqual(standIn.read().attached, []);
	});

	test("detaches by itself when its input ends while the image is attached", () => {
		const standIn = standInWith(withImage);
		const res = runSession(standIn, input());
		assert.deepEqual(lines(res.stdout), ["ATOMIC_CHECK_READY", "ATOMIC_CHECK_ATTACHED", "ATOMIC_CHECK_DETACHED"]);
		assert.deepEqual(standIn.read().attached, []);
	});

	test("attaches nothing when its input ends before it is given a folder", () => {
		const standIn = standInWith(withImage);
		const res = runSession(standIn, "");
		assert.equal(res.exitCode, 0, res.stderr);
		assert.deepEqual(lines(res.stdout), ["ATOMIC_CHECK_READY"]);
		assert.deepEqual(standIn.callsTo("Mount-DiskImage"), []);
	});

	test("refuses an image that is attached already, and leaves it attached", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.attached.push(IMG);
		});
		const res = runSession(standIn, input());
		assert.notEqual(res.exitCode, 0);
		assert.deepEqual(lines(res.stdout), ["ATOMIC_CHECK_READY", "ATOMIC_CHECK_ATTACHED_ELSEWHERE"]);
		assert.match(res.stderr, /The image is attached already: C:\\atomic\\images\\wt\.vhdx/u);
		assert.deepEqual(standIn.callsTo("Mount-DiskImage"), []);
		assert.deepEqual(standIn.read().attached, [IMG]);
	});

	test("refuses and detaches an image Windows attached offline", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			const disk = model.disks[0];
			if (disk) disk.IsOffline = true;
		});
		const res = runSession(standIn, input());
		assert.notEqual(res.exitCode, 0);
		assert.deepEqual(lines(res.stdout), ["ATOMIC_CHECK_READY", "ATOMIC_CHECK_NOT_ATTACHED"]);
		assert.match(res.stderr, /Windows attached the image offline: C:\\atomic\\images\\wt\.vhdx/u);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[IMG]]);
		assert.deepEqual(standIn.callsTo("Set-Disk"), []);
	});

	test("without a basic partition, shows the first non-reserved partition that has a size", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			const disk = model.disks[0];
			if (!disk) return;
			disk.partitions = [
				{ PartitionNumber: 1, Guid: "{R3}", Type: "Reserved", Size: 1024, AccessPaths: [] },
				{ PartitionNumber: 2, Guid: "{E3}", Type: "IFS", Size: 0, AccessPaths: [] },
				{ PartitionNumber: 3, Guid: "{P3}", Type: "IFS", Size: 2048, AccessPaths: [OUR_VOLUME] },
			];
		});
		const res = runSession(standIn, input("detach"));
		assert.equal(res.exitCode, 0, res.stderr);
		assert.deepEqual(standIn.callsTo("Add-PartitionAccessPath"), [["3", "3", `${FOLDER}\\`]]);
	});

	test("fails and detaches when the image has no data partition", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			const disk = model.disks[0];
			if (disk)
				disk.partitions = [{ PartitionNumber: 1, Guid: "{R3}", Type: "Reserved", Size: 1024, AccessPaths: [] }];
		});
		const res = runSession(standIn, input());
		assert.notEqual(res.exitCode, 0);
		assert.deepEqual(lines(res.stdout), ["ATOMIC_CHECK_READY", "ATOMIC_CHECK_NOT_ATTACHED"]);
		assert.match(res.stderr, /No data partition found in VHDX/u);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[IMG]]);
	});

	test("doesn't detach an image it didn't manage to attach, and gives no outcome", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.fail["Mount-DiskImage"] = "The file is in use.";
		});
		const res = runSession(standIn, input());
		assert.notEqual(res.exitCode, 0);
		assert.deepEqual(lines(res.stdout), ["ATOMIC_CHECK_READY"]);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), []);
	});

	test("the detach removes only the check folder's path, then detaches", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.disks[0]?.partitions[1]?.AccessPaths.push("C:\\keep\\");
		});
		const res = runSession(standIn, input("detach"));
		assert.equal(res.exitCode, 0, res.stderr);
		assert.deepEqual(standIn.callsTo("Remove-PartitionAccessPath"), [["3", "2", `${FOLDER}\\`]]);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[IMG]]);
		assert.deepEqual(standIn.read().attached, []);
	});

	test("the detach still detaches the image when the folder's path can't be removed", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.fail["Remove-PartitionAccessPath"] = "Access is denied.";
		});
		const res = runSession(standIn, input("detach"));
		assert.equal(res.exitCode, 0, res.stderr);
		assert.deepEqual(lines(res.stdout), ["ATOMIC_CHECK_READY", "ATOMIC_CHECK_ATTACHED", "ATOMIC_CHECK_DETACHED"]);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[IMG]]);
		assert.deepEqual(standIn.read().attached, []);
	});

	test("reports an image Windows still shows attached after the detach", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.stuckAttached.push(IMG);
		});
		const res = runSession(standIn, input("detach"));
		assert.notEqual(res.exitCode, 0);
		assert.deepEqual(lines(res.stdout), [
			"ATOMIC_CHECK_READY",
			"ATOMIC_CHECK_ATTACHED",
			"ATOMIC_CHECK_LEFT_ATTACHED",
		]);
	});
});

windowsScriptTest("the Windows script that checks which volume a worktree folder shows", () => {
	test("accepts a folder that shows no volume", () => {
		const standIn = standInWith(withImage);
		const res = standIn.run(windowsVerifyMountScript(IMG, MP));
		assert.equal(res.exitCode, 0, res.stderr);
		assert.deepEqual(lines(res.stdout), []);
	});

	test("accepts a folder that shows this image's volume, whatever the letter case of the image path", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			model.attached.push(IMG);
			model.disks[0]?.partitions[1]?.AccessPaths.push(MP_SLASH);
			const disk = model.disks[0];
			if (disk) disk.Location = IMG.toUpperCase();
		});
		const res = standIn.run(windowsVerifyMountScript(IMG, MP));
		assert.equal(res.exitCode, 0, res.stderr + res.stdout);
	});

	test("refuses with FOREIGN and exit 7 a folder that shows another image's volume", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			const other = imageDisk(7, "D:\\other.vhdx", "{P7}", OTHER_VOLUME);
			other.partitions[1]?.AccessPaths.push(MP_SLASH);
			model.disks.push(other);
		});
		const res = standIn.run(windowsVerifyMountScript(IMG, MP));
		assert.equal(res.exitCode, 7);
		assert.deepEqual(lines(res.stdout), ["FOREIGN\tD:\\other.vhdx"]);
	});

	test("refuses with FOREIGN and the volume name a folder that shows a volume of no image", () => {
		const standIn = standInWith((model) => {
			withImage(model);
			const other = imageDisk(0, "", "{P0}", OTHER_VOLUME);
			other.partitions[1]?.AccessPaths.push(MP_SLASH);
			model.disks.push(other);
		});
		const res = standIn.run(windowsVerifyMountScript(IMG, MP));
		assert.equal(res.exitCode, 7);
		assert.deepEqual(lines(res.stdout), [`FOREIGN\t${OTHER_VOLUME}`]);
	});
});

windowsScriptTest("the Windows script that reclaims a leftover read-only check folder", () => {
	test("removes the folder's access path, detaches the check image and prints BARE", () => {
		const standIn = standInWith();
		const folder = join(standIn.dir, "check");
		mkdirSync(folder);
		const image = join(standIn.dir, "wt.vhdx");
		writeFileSync(image, "vhdx");
		standIn.update((model) => {
			model.images[image] = 3;
			model.attached.push(image);
			const disk = imageDisk(3, image, "{P3}", OUR_VOLUME);
			disk.partitions[1]?.AccessPaths.push(`${folder}\\`);
			model.disks.push(disk);
		});
		const res = standIn.run(windowsReclaimReadOnlyCheckScript(image, folder));
		assert.equal(res.exitCode, 0, res.stderr + res.stdout);
		assert.deepEqual(lines(res.stdout), ["BARE"]);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), [[image]]);
		assert.deepEqual(standIn.read().attached, []);
	});

	test("stops with an error before detaching when removing the access path fails", () => {
		const standIn = standInWith();
		const folder = join(standIn.dir, "check");
		mkdirSync(folder);
		const image = join(standIn.dir, "wt.vhdx");
		writeFileSync(image, "vhdx");
		standIn.update((model) => {
			model.images[image] = 3;
			model.attached.push(image);
			const disk = imageDisk(3, image, "{P3}", OUR_VOLUME);
			disk.partitions[1]?.AccessPaths.push(`${folder}\\`);
			model.disks.push(disk);
			model.fail["Remove-PartitionAccessPath"] = "access denied";
		});
		const res = standIn.run(windowsReclaimReadOnlyCheckScript(image, folder));
		assert.notEqual(res.exitCode, 0);
		assert.deepEqual(lines(res.stdout), []);
		assert.deepEqual(standIn.callsTo("Dismount-DiskImage"), []);
		assert.deepEqual(standIn.read().attached, [image]);
	});
});

windowsScriptTest("the Windows script that checks folder and image attachment in one run", () => {
	test("leaves the folder unanswered when Get-Partition fails, still reports the image and exits 0", () => {
		const standIn = standInWith();
		const image = join(standIn.dir, "wt.vhdx");
		writeFileSync(image, "vhdx");
		standIn.update((model) => {
			model.images[image] = 3;
			model.attached.push(image);
			model.disks.push(imageDisk(3, image, "{P3}", OUR_VOLUME));
			model.fail["Get-Partition"] = "RPC server unavailable";
		});
		const res = standIn.run(windowsAttachmentScript(image, MP));
		assert.equal(res.exitCode, 0, res.stderr + res.stdout);
		assert.deepEqual(lines(res.stdout), ["image:attached"]);
	});

	test("leaves the image unanswered when Get-DiskImage fails, still reports the folder and exits 0", () => {
		const standIn = standInWith();
		const image = join(standIn.dir, "wt.vhdx");
		writeFileSync(image, "vhdx");
		standIn.update((model) => {
			model.images[image] = 3;
			model.attached.push(image);
			const disk = imageDisk(3, image, "{P3}", OUR_VOLUME);
			disk.partitions[1]?.AccessPaths.push(MP_SLASH);
			model.disks.push(disk);
			model.fail["Get-DiskImage"] = "storage service unavailable";
		});
		const res = standIn.run(windowsAttachmentScript(image, MP));
		assert.equal(res.exitCode, 0, res.stderr + res.stdout);
		assert.deepEqual(lines(res.stdout), ["folder:mounted"]);
	});
});
