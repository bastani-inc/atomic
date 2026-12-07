import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
	/**
	 * Has every later `op` request refused with `{ ok: false, code, message }`, as a helper refuses it. `{attachment}` in
	 * either stands for the request's attachment token, as a helper that echoes it would send.
	 */
	refuse(op: string, code: string, message: string): void;
	/**
	 * Has every later `op` request answered with a line that isn't JSON, as when an answer is lost or garbled: the
	 * caller can't tell whether the helper did what it asked.
	 */
	garble(op: string): void;
	/** Answers later `op` requests as usual again, after `refuse` or `garble`. */
	answerNormally(op: string): void;
}

export interface StandInMountHelperOptions {
	/** Where the socket, the request log and the helper's clones live. */
	readonly root: string;
	/**
	 * Where the helper makes a sleeping machine's memory files (default `root`): a folder on tmpfs, ext4 or XFS, which
	 * Atomic reads memory files from.
	 */
	readonly memoryFiles?: string;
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
	/**
	 * What `attach-disk` answers as `memory`, whether it verified a memory snapshot for the disk: `true` with this set,
	 * or, as the pool's helper does, when `<images>/<imageId>.memory/` holds the three memory files (default `false`).
	 */
	readonly diskMemory?: boolean;
	/**
	 * Whether `attach-disk` answers without an attachment token and a virtual machine's disk detaches by its ID alone, as
	 * helpers did before attachment tokens (default `false`). Otherwise, as the pool's helper does, each `attach-disk`
	 * answers a fresh token (`"attachment"`, 32 lowercase hex characters), and a detach of that disk must send it: a
	 * missing or different token is refused `other-owner`, one that isn't 32 lowercase hex `malformed`, and a token for
	 * an image with no disk `not-attached`; and `attach-disk` of an image already attached, as a disk or a slot, is
	 * refused `attached`, keeping that attach and its token.
	 */
	readonly legacyDisks?: boolean;
	/**
	 * How a checkpoint asked for a sleeping machine's memory (`"sleep": true`) answers. As the pool's helper does, it
	 * hands over the clone's descriptor and three memory files it makes (`memory-ranges`, 16 MiB with 64 KiB of 0x5a at
	 * 2 MiB; `state.json`; `config.json`), and signs what it says about them into the attestation: an envelope whose
	 * `payload` is base64url JSON holding `terminal` and each file's `{digest, bytes}`. The answer is marked as the
	 * machine's last checkpoint (`"ok"`, the default); without that mark (`"not-terminal"`); with two memory files
	 * (`"two-files"`); giving the memory file, or the configuration file, a length it doesn't have (`"wrong-length"`,
	 * `"wrong-config-length"`); leaving the configuration file's length out (`"no-config-length"`); with those fields
	 * loose in the answer and no attestation (`"loose"`); with a fifth descriptor after the three (`"surplus-fds"`); or
	 * as JSON `null` with all four descriptors (`"null-reply"`).
	 */
	readonly sleepAnswer?:
		| "ok"
		| "not-terminal"
		| "two-files"
		| "wrong-length"
		| "wrong-config-length"
		| "no-config-length"
		| "loose"
		| "surplus-fds"
		| "null-reply";
	/**
	 * Whether each answer also hands over a descriptor nothing asked for: `attach` one (a copy of the image's), and a
	 * checkpoint (without `"sleep"`) or `open` a second copy of the clone's after the clone's own (default `false`).
	 */
	readonly extraDescriptor?: boolean;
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
import array, base64, hashlib, json, os, re, secrets, shutil, socket, sys

sock_path, log_path, images, slots, make_slots, attest, root, copy_attach, disk_memory, sleep_answer, extra_fd, memory_root, legacy_disks = sys.argv[1:14]
# What refuse() asked the helper to refuse: op -> {code, message}, next to the request log.
refusals_path = log_path[: -len("-requests.jsonl")] + "-refusals.json"
if os.path.exists(sock_path):
    os.unlink(sock_path)
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(16)
clones = {}
attached = set()
disks = {}
count = 0
sys.stdout.write("READY\n")
sys.stdout.flush()

def answer(conn, body, fd=None):
    data = (json.dumps(body) + "\n").encode("utf-8")
    fds = [] if fd is None else (fd if isinstance(fd, list) else [fd])
    if not fds:
        conn.sendall(data)
    else:
        conn.sendmsg([data], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", fds))])

def memory_files(count):
    # A sleeping machine's memory as a monitor writes it: a sparse memory file and two small ones, readable only
    # through the descriptors handed over.
    made = []
    for name, size, data in (("memory-ranges", 16 * 1024 * 1024, (2 * 1024 * 1024, b"\x5a" * 65536)),
                             ("state.json", None, (0, b'{"cpus":2}')),
                             ("config.json", None, (0, b'{"memory":16}'))):
        path = os.path.join(memory_root, "%s.ckpt-%d" % (name, count))
        with open(path, "wb") as f:
            f.seek(data[0])
            f.write(data[1])
            if size is not None:
                f.truncate(size)
        fd = os.open(path, os.O_RDONLY)
        os.chmod(path, 0)
        made.append((name, fd, os.fstat(fd).st_size))
    return made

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
        refusals = json.load(open(refusals_path)) if os.path.exists(refusals_path) else {}
        if op in refusals and refusals[op].get("garble"):
            conn.sendall(b"{garbled\n")
        elif op in refusals:
            echo = lambda text: text.replace("{attachment}", str(req.get("attachment", "")))
            answer(conn, {"ok": False, "code": echo(refusals[op]["code"]), "message": echo(refusals[op]["message"])})
        elif op == "attach":
            if make_slots == "1":
                os.makedirs(os.path.join(slots, req["slot"] + ".root"), exist_ok=True)
            attached.add(req["imageId"])
            if copy_attach == "1":
                shutil.copyfile(os.path.join(images, req["imageId"] + ".img"), os.path.join(root, req["imageId"] + ".attached"))
            if extra_fd == "1":
                extra = os.open(os.path.join(images, req["imageId"] + ".img"), os.O_RDONLY)
                answer(conn, {"ok": True, "op": "attach"}, extra)
                os.close(extra)
            else:
                answer(conn, {"ok": True, "op": "attach"})
        elif op == "attach-disk":
            # As a real helper does: exactly the image, the generation and the record, and no slot.
            if sorted(req.keys()) != ["generation", "imageId", "op", "record"]:
                answer(conn, {"ok": False, "code": "malformed", "message": "attach-disk takes exactly imageId, generation and record"})
            elif not os.path.exists(os.path.join(images, req["imageId"] + ".img")):
                answer(conn, {"ok": False, "code": "not-found", "message": "no such image"})
            elif legacy_disks != "1" and req["imageId"] in attached:
                # As the pool's helper does: a held disk or slot keeps its attach, and no new token is given.
                answer(conn, {"ok": False, "code": "attached", "message": "The image %s is attached." % req["imageId"]})
            else:
                attached.add(req["imageId"])
                memory_dir = os.path.join(images, req["imageId"] + ".memory")
                placed = all(os.path.isfile(os.path.join(memory_dir, name)) for name in ("memory-ranges", "state.json", "config.json"))
                body = {"ok": True, "op": "attach-disk", "memory": disk_memory == "1" or placed}
                if legacy_disks != "1":
                    disks[req["imageId"]] = body["attachment"] = secrets.token_hex(16)
                answer(conn, body)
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
            if req.get("sleep") is True:
                made = memory_files(count)
                if sleep_answer == "two-files":
                    os.close(made[2][1])
                    made = made[:2]
                fields = {"purpose": "checkpoint", "generation": req.get("generation"), "baseId": req.get("baseId"),
                          "chain": req.get("chain"), "turn": req.get("turn")}
                fields["terminal"] = sleep_answer != "not-terminal"
                fields["memory"] = {"digest": "d", "bytes": made[0][2] + (4096 if sleep_answer == "wrong-length" else 0)}
                fields["state"] = {"digest": "d", "bytes": made[1][2]}
                fields["config"] = {"digest": "d"}
                if len(made) > 2 and sleep_answer != "no-config-length":
                    fields["config"]["bytes"] = made[2][2] + (1 if sleep_answer == "wrong-config-length" else 0)
                if sleep_answer == "loose":
                    body.pop("attestation", None)
                    body.update(fields)
                else:
                    payload = json.dumps(fields, sort_keys=True, separators=(",", ":")).encode("utf-8")
                    body["attestation"] = {"v": 1, "keyId": "stand-in", "signature": "stand-in",
                                           "payload": base64.urlsafe_b64encode(payload).rstrip(b"=").decode("ascii")}
                answer(conn, None if sleep_answer == "null-reply" else body, [fd] + [entry[1] for entry in made] + ([fd] if sleep_answer == "surplus-fds" else []))
                for entry in made:
                    os.close(entry[1])
            else:
                answer(conn, body, [fd, fd] if extra_fd == "1" else fd)
        elif op == "open":
            kept = clones.get(req.get("handle"))
            if kept is None:
                answer(conn, {"ok": False, "code": "not-found", "message": "no clone"})
            else:
                answer(conn, {"ok": True, "op": "open"}, [kept[1], kept[1]] if extra_fd == "1" else kept[1])
        elif op == "release":
            kept = clones.pop(req.get("handle"), None)
            if kept is None:
                answer(conn, {"ok": False, "code": "not-found", "message": "no clone"})
            else:
                os.close(kept[1])
                os.chmod(kept[0], 0o600)
                os.unlink(kept[0])
                answer(conn, {"ok": True, "op": "release"})
        elif op == "image-digest":
            # A digest of every byte of the image, only while nothing has it attached.
            if req.get("imageId") in attached:
                answer(conn, {"ok": False, "code": "attached", "message": "The image %s is attached." % req.get("imageId")})
            else:
                digest = hashlib.sha256()
                with open(os.path.join(images, req["imageId"] + ".img"), "rb") as image:
                    for chunk in iter(lambda: image.read(1 << 20), b""):
                        digest.update(chunk)
                answer(conn, {"ok": True, "op": "image-digest", "digest": digest.hexdigest()})
        elif op == "detach" and ("attachment" in req or req.get("imageId") in disks):
            # A virtual machine's disk detaches only with the token of the attach that holds it.
            token = req.get("attachment")
            if "attachment" in req and not (isinstance(token, str) and re.fullmatch("[0-9a-f]{32}", token)):
                answer(conn, {"ok": False, "code": "malformed", "message": "attachment must be 32 lowercase hex characters"})
            elif req.get("imageId") not in disks:
                answer(conn, {"ok": False, "code": "not-attached", "message": "The image %s has no disk." % req.get("imageId")})
            elif token != disks[req["imageId"]]:
                answer(conn, {"ok": False, "code": "other-owner", "message": "The disk %s is held by another attach." % req.get("imageId")})
            else:
                del disks[req["imageId"]]
                attached.discard(req["imageId"])
                answer(conn, {"ok": True, "op": "detach"})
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
			options.sleepAnswer ?? "ok",
			options.extraDescriptor === true ? "1" : "0",
			options.memoryFiles ?? options.root,
			options.legacyDisks === true ? "1" : "0",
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
		refuse(op, code, message) {
			const path = join(options.root, `${name}-refusals.json`);
			const refusals = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : {};
			writeFileSync(path, JSON.stringify({ ...refusals, [op]: { code, message } }));
		},
		garble(op) {
			const path = join(options.root, `${name}-refusals.json`);
			const refusals = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : {};
			writeFileSync(path, JSON.stringify({ ...refusals, [op]: { garble: true } }));
		},
		answerNormally(op) {
			const path = join(options.root, `${name}-refusals.json`);
			const refusals = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : {};
			delete refusals[op];
			writeFileSync(path, JSON.stringify(refusals));
		},
	};
}

async function startPipeHelper(options: StandInMountHelperOptions, name: string): Promise<StandInMountHelper> {
	const path = `\\\\.\\pipe\\atomic-stand-in-helper-${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	const received: Record<string, unknown>[] = [];
	const clones = new Map<string, string>();
	const attached = new Set<string>();
	const disks = new Map<string, string>();
	const refusals = new Map<string, { readonly code: string; readonly message: string }>();
	const garbled = new Set<string>();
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
			const refused = refusals.get(request.op!);
			if (garbled.has(request.op!)) {
				socket.end("{garbled\n");
				return;
			}
			if (refused !== undefined) {
				const echo = (text: string) => text.replaceAll("{attachment}", String(request.attachment ?? ""));
				response = { ok: false, code: echo(refused.code), message: echo(refused.message) };
			} else if (request.op === "attach") {
				if (options.makeSlots !== false)
					mkdirSync(join(options.slots, `${request.slot}.root`), { recursive: true });
				attached.add(request.imageId!);
			} else if (request.op === "attach-disk" && options.legacyDisks !== true && attached.has(request.imageId!)) {
				// As the pool's helper does: a held disk or slot keeps its attach, and no new token is given.
				response = { ok: false, code: "attached", message: `The image ${request.imageId} is attached.` };
			} else if (request.op === "attach-disk") {
				attached.add(request.imageId!);
				response = { ok: true, op: "attach-disk", memory: options.diskMemory === true };
				if (options.legacyDisks !== true) {
					const attachment = randomBytes(16).toString("hex");
					disks.set(request.imageId!, attachment);
					response = { ...response, attachment };
				}
			} else if (request.op === "image-digest") {
				// A digest of every byte of the image, only while nothing has it attached.
				response = attached.has(request.imageId!)
					? { ok: false, code: "attached", message: `The image ${request.imageId} is attached.` }
					: {
							ok: true,
							op: "image-digest",
							digest: createHash("sha256")
								.update(readFileSync(join(options.images, `${request.imageId}.img`)))
								.digest("hex"),
						};
			} else if (request.op === "detach" && ("attachment" in request || disks.has(request.imageId!))) {
				// A virtual machine's disk detaches only with the token of the attach that holds it.
				const token: unknown = request.attachment;
				if ("attachment" in request && !(typeof token === "string" && /^[0-9a-f]{32}$/u.test(token))) {
					response = { ok: false, code: "malformed", message: "attachment must be 32 lowercase hex characters" };
				} else if (!disks.has(request.imageId!)) {
					response = { ok: false, code: "not-attached", message: `The image ${request.imageId} has no disk.` };
				} else if (token !== disks.get(request.imageId!)) {
					response = {
						ok: false,
						code: "other-owner",
						message: `The disk ${request.imageId} is held by another attach.`,
					};
				} else {
					disks.delete(request.imageId!);
					attached.delete(request.imageId!);
				}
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
		refuse(op, code, message) {
			refusals.set(op, { code, message });
		},
		garble(op) {
			garbled.add(op);
		},
		answerNormally(op) {
			garbled.delete(op);
			refusals.delete(op);
		},
	};
}
