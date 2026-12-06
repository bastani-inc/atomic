import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

/** A stand-in for a host's root mount helper, speaking Atomic's ID-only JSON-line requests. */
export interface StandInMountHelper {
	/** The socket (named pipe on Windows) to pass as `--mount-helper`. */
	readonly path: string;
	/** Every request received so far, in order. */
	readonly requests: Record<string, unknown>[];
	/** The `op` of every request received so far, in order. */
	readonly ops: string[];
	/** Forgets the requests received so far. */
	clear(): void;
}

export interface StandInMountHelperOptions {
	/** Where the socket, the request log and the helper's clones live. */
	readonly root: string;
	/** The helper's images folder: an image is `<images>/<imageId>.img`. */
	readonly images: string;
	/** The helper's slots folder: a worktree is `<slots>/<slot>.root`. */
	readonly slots: string;
	/** Distinguishes several helpers under one root. */
	readonly name?: string;
	/** Whether `attach` makes the slot's folder, as a real helper does (default `true`). */
	readonly makeSlots?: boolean;
	/** Whether a checkpoint answers with an attestation naming its generation, base and turn (default `false`). */
	readonly attest?: boolean;
	/**
	 * Whether `attach` mounts a private copy of the image, as a helper that checks the bytes it attaches does: edits and
	 * checkpoints then use `<root>/<imageId>.attached`, and the image in the images folder isn't written (default
	 * `false`: in place). Linux and macOS only.
	 */
	readonly copyAttach?: boolean;
	/** What `attach-disk` answers as `memory`: whether it verified a memory snapshot for the disk (default `false`). */
	readonly diskMemory?: boolean;
	/** Registers how to stop the helper when the test ends. */
	readonly onCleanup: (cleanup: () => Promise<void> | void) => void;
}

/**
 * On Linux and macOS a Python helper on a Unix socket hands each checkpoint over as a read-only descriptor through
 * `SCM_RIGHTS`, as a real helper does, with the clone itself made unreadable by path. On Windows a named pipe answers
 * with the clone's path, as a Windows helper does.
 */
export async function startStandInMountHelper(options: StandInMountHelperOptions): Promise<StandInMountHelper> {
	const name = options.name ?? "helper";
	mkdirSync(options.root, { recursive: true });
	return process.platform === "win32" ? startPipeHelper(options, name) : startSocketHelper(options, name);
}

const PYTHON_HELPER = String.raw`
import array, json, os, shutil, socket, sys

sock_path, log_path, images, slots, make_slots, attest, root, copy_attach, disk_memory = sys.argv[1:10]
if os.path.exists(sock_path):
    os.unlink(sock_path)
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(16)
clones = {}
attached = set()
count = 0
sys.stdout.write("READY\n")
sys.stdout.flush()

def answer(conn, body, fd=None):
    data = (json.dumps(body) + "\n").encode("utf-8")
    if fd is None:
        conn.sendall(data)
    else:
        conn.sendmsg([data], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [fd]))])

while True:
    conn, _ = srv.accept()
    try:
        raw = b""
        while b"\n" not in raw:
            chunk = conn.recv(65536)
            if not chunk:
                break
            raw += chunk
        if not raw:
            continue
        req = json.loads(raw.split(b"\n")[0].decode("utf-8"))
        with open(log_path, "a") as log:
            log.write(json.dumps(req) + "\n")
        op = req.get("op")
        if op == "attach":
            if make_slots == "1":
                os.makedirs(os.path.join(slots, req["slot"] + ".root"), exist_ok=True)
            attached.add(req["imageId"])
            if copy_attach == "1":
                shutil.copyfile(os.path.join(images, req["imageId"] + ".img"), os.path.join(root, req["imageId"] + ".attached"))
            answer(conn, {"ok": True, "op": "attach"})
        elif op == "attach-disk":
            # As a real helper does: exactly the image, the generation and the record, and no slot.
            if sorted(req.keys()) != ["generation", "imageId", "op", "record"]:
                answer(conn, {"ok": False, "code": "malformed", "message": "attach-disk takes exactly imageId, generation and record"})
            elif not os.path.exists(os.path.join(images, req["imageId"] + ".img")):
                answer(conn, {"ok": False, "code": "not-found", "message": "no such image"})
            else:
                attached.add(req["imageId"])
                answer(conn, {"ok": True, "op": "attach-disk", "memory": disk_memory == "1"})
        elif op == "checkpoint":
            image = os.path.join(images, req["imageId"] + ".img")
            if copy_attach == "1" and req["imageId"] in attached:
                image = os.path.join(root, req["imageId"] + ".attached")
            if not os.path.exists(image):
                answer(conn, {"ok": False, "code": "not-found", "message": "no such image"})
                continue
            count += 1
            clone = os.path.join(root, "%s.helper-%d" % (req["imageId"], count))
            shutil.copyfile(image, clone)
            fd = os.open(clone, os.O_RDONLY)
            os.chmod(clone, 0)
            handle = "h-%d" % count
            clones[handle] = (clone, fd)
            body = {"ok": True, "op": "checkpoint", "handle": handle}
            if attest == "1":
                body["attestation"] = {"generation": req.get("generation"), "baseId": req.get("baseId"), "turn": req.get("turn")}
            answer(conn, body, fd)
        elif op == "open":
            kept = clones.get(req.get("handle"))
            if kept is None:
                answer(conn, {"ok": False, "code": "not-found", "message": "no clone"})
            else:
                answer(conn, {"ok": True, "op": "open"}, kept[1])
        elif op == "release":
            kept = clones.pop(req.get("handle"), None)
            if kept is None:
                answer(conn, {"ok": False, "code": "not-found", "message": "no clone"})
            else:
                os.close(kept[1])
                os.chmod(kept[0], 0o600)
                os.unlink(kept[0])
                answer(conn, {"ok": True, "op": "release"})
        elif op == "detach":
            # As a real helper does, a detach of an image it hasn't attached answers not-attached.
            if req.get("imageId") in attached:
                attached.discard(req["imageId"])
                if copy_attach == "1":
                    os.unlink(os.path.join(root, req["imageId"] + ".attached"))
                answer(conn, {"ok": True, "op": "detach"})
            else:
                answer(conn, {"ok": False, "code": "not-attached", "message": "The image %s isn't attached." % req.get("imageId")})
        else:
            answer(conn, {"ok": False, "code": "malformed", "message": "unknown op"})
    finally:
        conn.close()
`;

async function startSocketHelper(options: StandInMountHelperOptions, name: string): Promise<StandInMountHelper> {
	const path = join(options.root, `${name}.sock`);
	const log = join(options.root, `${name}-requests.jsonl`);
	writeFileSync(log, "");
	const child = spawn(
		"python3",
		[
			"-c",
			PYTHON_HELPER,
			path,
			log,
			options.images,
			options.slots,
			options.makeSlots === false ? "0" : "1",
			options.attest === true ? "1" : "0",
			options.root,
			options.copyAttach === true ? "1" : "0",
			options.diskMemory === true ? "1" : "0",
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	options.onCleanup(() => {
		child.kill("SIGKILL");
	});
	await new Promise<void>((resolveReady, rejectReady) => {
		let out = "";
		let err = "";
		child.stdout.on("data", (data: Buffer) => {
			out += data.toString("utf8");
			if (out.includes("READY")) resolveReady();
		});
		child.stderr.on("data", (data: Buffer) => {
			err += data.toString("utf8");
		});
		child.once("error", rejectReady);
		child.once("exit", (code) => rejectReady(new Error(`The stand-in mount helper exited (${code}): ${err}`)));
	});
	const read = (): Record<string, unknown>[] =>
		existsSync(log)
			? readFileSync(log, "utf8")
					.split("\n")
					.filter((line) => line !== "")
					.map((line) => JSON.parse(line) as Record<string, unknown>)
			: [];
	return {
		path,
		get requests() {
			return read();
		},
		get ops() {
			return read().map((request) => String(request.op));
		},
		clear() {
			writeFileSync(log, "");
		},
	};
}

async function startPipeHelper(options: StandInMountHelperOptions, name: string): Promise<StandInMountHelper> {
	const path = `\\\\.\\pipe\\atomic-stand-in-helper-${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	const received: Record<string, unknown>[] = [];
	const clones = new Map<string, string>();
	const attached = new Set<string>();
	let count = 0;
	const server = createServer((socket) => {
		let raw = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			raw += chunk;
			const newline = raw.indexOf("\n");
			if (newline < 0) return;
			const request = JSON.parse(raw.slice(0, newline)) as Record<string, string>;
			received.push(request);
			let response: Record<string, unknown> = { ok: true, op: request.op };
			if (request.op === "attach") {
				if (options.makeSlots !== false)
					mkdirSync(join(options.slots, `${request.slot}.root`), { recursive: true });
				attached.add(request.imageId!);
			} else if (request.op === "attach-disk") {
				attached.add(request.imageId!);
				response = { ok: true, op: "attach-disk", memory: options.diskMemory === true };
			} else if (request.op === "detach") {
				// As a real helper does, a detach of an image it hasn't attached answers not-attached.
				if (!attached.delete(request.imageId!)) {
					response = { ok: false, code: "not-attached", message: `The image ${request.imageId} isn't attached.` };
				}
			} else if (request.op === "checkpoint") {
				const image = join(options.images, `${request.imageId}.img`);
				if (!existsSync(image)) {
					response = { ok: false, code: "not-found", message: "no such image" };
				} else {
					count += 1;
					const clonePath = join(options.root, `${request.imageId}.helper-${count}`);
					copyFileSync(image, clonePath);
					const handle = `h-${count}`;
					clones.set(handle, clonePath);
					response = {
						ok: true,
						op: "checkpoint",
						clonePath,
						handle,
						...(options.attest === true
							? {
									attestation: {
										generation: request.generation,
										baseId: request.baseId,
										turn: request.turn,
									},
								}
							: {}),
					};
				}
			} else if (request.op === "release") {
				const clonePath = clones.get(request.handle!);
				clones.delete(request.handle!);
				if (clonePath === undefined) response = { ok: false, code: "not-found", message: "no clone" };
				else rmSync(clonePath, { force: true });
			} else {
				response = { ok: false, code: "malformed", message: "unknown op" };
			}
			socket.end(`${JSON.stringify(response)}\n`);
		});
	});
	await new Promise<void>((resolveListening, rejectListening) => {
		server.once("error", rejectListening);
		server.listen(path, () => resolveListening());
	});
	options.onCleanup(() => new Promise<void>((resolveClosed) => server.close(() => resolveClosed())));
	return {
		path,
		get requests() {
			return [...received];
		},
		get ops() {
			return received.map((request) => String(request.op));
		},
		clear() {
			received.length = 0;
		},
	};
}
