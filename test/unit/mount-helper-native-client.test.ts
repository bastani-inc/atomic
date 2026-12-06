import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeNativeFd, mountHelperRequest } from "@bastani/atomic-natives";
import { afterAll, beforeAll, describe, test } from "vitest";

const helperScript = `
import array, os, socket, sys, threading, time

sock_path, file_a, file_b = sys.argv[1], sys.argv[2], sys.argv[3]
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(16)
sys.stdout.write("READY\\n")
sys.stdout.flush()

def handle(conn):
    try:
        raw = b""
        while b"\\n" not in raw:
            chunk = conn.recv(8192)
            if not chunk:
                break
            raw += chunk
        scenario = raw.decode("utf-8", "replace").strip()
        if scenario.startswith('{"echo"'):
            conn.sendall(("%d\\n" % len(raw)).encode())
        elif scenario == "split":
            for part in [b'{"ok":', b'true,"pa', b'rts":3}\\n']:
                conn.sendall(part)
                time.sleep(0.05)
        elif scenario == "exact-limit":
            conn.sendall(b"a" * 65535 + b"\\n")
        elif scenario == "over-limit":
            conn.sendall(b"b" * 70000)
        elif scenario == "eof-without-newline":
            conn.sendall(b'{"ok":true}')
        elif scenario == "trailing":
            conn.sendall(b'{"first":1}\\n{"second":2}\\n')
        elif scenario == "bad-utf8":
            conn.sendall(b"\\xff\\xfe\\n")
        elif scenario == "silent":
            time.sleep(3)
        elif scenario == "two-fds":
            fa = os.open(file_a, os.O_RDONLY)
            fb = os.open(file_b, os.O_RDONLY)
            conn.sendmsg([b'{"ok":true}\\n'], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [fa, fb]))])
            os.close(fa)
            os.close(fb)
        elif scenario == "fd-then-bad-utf8":
            fa = os.open(file_a, os.O_RDONLY)
            conn.sendmsg([b"\\xff\\n"], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [fa]))])
            os.close(fa)
    except OSError:
        pass
    finally:
        conn.close()

while True:
    conn, _ = srv.accept()
    threading.Thread(target=handle, args=(conn,), daemon=True).start()
`;

const onWindows = process.platform === "win32";
const hasPython = !onWindows && spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

let root = "";
let socketPath = "";
let fileA = "";
let fileB = "";
let helper: ChildProcess | undefined;

function hasErrorCode(code: string): (err: unknown) => boolean {
	return (err: unknown) => err instanceof Error && (err as { code?: unknown }).code === code;
}

function readAll(fd: number): string {
	const buf = Buffer.alloc(64);
	const n = readSync(fd, buf, 0, buf.length, 0);
	return buf.subarray(0, n).toString("utf8");
}

function ask(scenario: string, timeoutMs = 5_000) {
	return mountHelperRequest({ socketPath, requestJson: scenario, timeoutMs });
}

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "atomic-helper-client-"));
	socketPath = join(root, "h.sock");
	fileA = join(root, "a.txt");
	fileB = join(root, "b.txt");
	writeFileSync(fileA, "first descriptor");
	writeFileSync(fileB, "second descriptor");
	if (!hasPython) return;
	const child = spawn("python3", ["-c", helperScript, socketPath, fileA, fileB], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	helper = child;
	await new Promise<void>((resolve, reject) => {
		let out = "";
		child.stdout?.on("data", (d: Buffer) => {
			out += d.toString("utf8");
			if (out.includes("READY")) resolve();
		});
		child.once("exit", (code) => reject(new Error(`helper exited early: ${code}`)));
	});
});

afterAll(() => {
	helper?.kill("SIGKILL");
	if (root) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(onWindows)("mount helper client limits", () => {
	test("refuses requests over 4096 bytes before connecting and sends ones at the limit", async () => {
		const missing = join(root, "no-such.sock");
		await assert.rejects(
			mountHelperRequest({ socketPath: missing, requestJson: "x".repeat(4096) }),
			hasErrorCode("INVALID_INPUT"),
		);
		await assert.rejects(
			mountHelperRequest({ socketPath: missing, requestJson: `${"x".repeat(4095)}\n` }),
			hasErrorCode("IO"),
		);
		if (!hasPython) return;
		const atLimit = `{"echo":"${"y".repeat(4095 - 11)}"}`;
		assert.equal(atLimit.length, 4095);
		const echoed = await ask(atLimit);
		assert.equal(echoed.responseJson, "4096");
	});

	test.skipIf(!hasPython)("assembles a response that arrives in pieces", async () => {
		const res = await ask("split");
		assert.equal(res.responseJson, '{"ok":true,"parts":3}');
		assert.equal(res.fd, undefined);
	});

	test.skipIf(!hasPython)("accepts a response at the size limit and refuses a larger one", async () => {
		const res = await ask("exact-limit");
		assert.equal(res.responseJson.length, 65535);
		await assert.rejects(ask("over-limit"), hasErrorCode("CORRUPT"));
	});

	test.skipIf(!hasPython)(
		"returns the first line only, or everything when the helper closes without a newline",
		async () => {
			assert.equal((await ask("trailing")).responseJson, '{"first":1}');
			assert.equal((await ask("eof-without-newline")).responseJson, '{"ok":true}');
		},
	);

	test.skipIf(!hasPython)("refuses responses that are not UTF-8", async () => {
		await assert.rejects(ask("bad-utf8"), hasErrorCode("CORRUPT"));
		await assert.rejects(ask("fd-then-bad-utf8"), hasErrorCode("CORRUPT"));
	});

	test.skipIf(!hasPython)("gives up on a silent helper after the timeout", async () => {
		const started = Date.now();
		await assert.rejects(ask("silent", 300), hasErrorCode("IO"));
		assert.ok(Date.now() - started < 2_500, "the request waits about as long as the timeout");
	});

	test.skipIf(!hasPython)("keeps the first passed descriptor open and readable", async () => {
		const res = await ask("two-fds");
		assert.equal(res.responseJson, '{"ok":true}');
		assert.equal(typeof res.fd, "number");
		const fd = res.fd as number;
		assert.equal(readAll(fd), "first descriptor");
		closeNativeFd(fd);
		assert.throws(
			() => fstatSync(fd),
			(err: NodeJS.ErrnoException) => err.code === "EBADF",
		);
	});
});

describe.skipIf(onWindows)("closing native descriptors", () => {
	test("leaves non-helper descriptors open and ignores invalid descriptor numbers", () => {
		const fd = openSync(fileA, "r");
		try {
			closeNativeFd(fd);
			assert.equal(readAll(fd), "first descriptor");
		} finally {
			closeSync(fd);
		}
		closeNativeFd(-1);
		closeNativeFd(2 ** 40);
		const other = openSync(fileB, "r");
		try {
			closeNativeFd(-other);
			assert.equal(readAll(other), "second descriptor");
		} finally {
			closeSync(other);
		}
	});
});

describe.runIf(onWindows)("mount helper client over a named pipe", () => {
	const pipePath = `\\\\.\\pipe\\atomic-helper-client-${process.pid}`;
	let server: Server | undefined;

	const replies: Record<string, (socket: Socket) => void> = {
		split: (socket) => {
			socket.write('{"ok":');
			setTimeout(() => socket.write('true,"parts":3}\n'), 50);
		},
		"exact-limit": (socket) => socket.write(`${"a".repeat(65535)}\n`),
		"over-limit": (socket) => socket.write(`${"b".repeat(70000)}\n`),
		crlf: (socket) => socket.write('{"ok":true}\r\n'),
		trailing: (socket) => socket.write('{"first":1}\n{"second":2}\n'),
	};

	beforeAll(async () => {
		server = createServer((socket) => {
			let raw = "";
			socket.on("data", (chunk) => {
				raw += chunk.toString("utf8");
				if (!raw.includes("\n")) return;
				const scenario = raw.trim();
				if (scenario.startsWith('{"echo"')) socket.write(`${Buffer.byteLength(raw)}\n`);
				else replies[scenario]?.(socket);
			});
			socket.on("error", () => {});
		});
		await new Promise<void>((resolve) => server?.listen(pipePath, resolve));
	});

	afterAll(() => {
		server?.close();
	});

	const askPipe = (requestJson: string) => mountHelperRequest({ socketPath: pipePath, requestJson });

	test("refuses requests over 4096 bytes and sends ones at the limit", async () => {
		await assert.rejects(askPipe("x".repeat(4096)), hasErrorCode("INVALID_INPUT"));
		const atLimit = `{"echo":"${"y".repeat(4095 - 11)}"}`;
		assert.equal((await askPipe(atLimit)).responseJson, "4096");
		await assert.rejects(
			mountHelperRequest({ socketPath: `${pipePath}-missing`, requestJson: `${"x".repeat(4095)}\n` }),
			hasErrorCode("IO"),
		);
	});

	test("assembles a split response and strips the line ending", async () => {
		assert.equal((await askPipe("split")).responseJson, '{"ok":true,"parts":3}');
		assert.equal((await askPipe("crlf")).responseJson, '{"ok":true}');
		assert.equal((await askPipe("trailing")).responseJson, '{"first":1}');
	});

	test("accepts a response at the size limit and refuses a larger one", async () => {
		assert.equal((await askPipe("exact-limit")).responseJson.length, 65535);
		await assert.rejects(askPipe("over-limit"), hasErrorCode("CORRUPT"));
	});
});
