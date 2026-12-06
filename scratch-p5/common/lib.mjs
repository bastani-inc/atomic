// lib.mjs: shared helpers for the PRB-P5 matrix drivers (Linux, Windows, macOS; Node 24).
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const IS_WIN = platform() === "win32";
export const IS_MAC = platform() === "darwin";

export function globalRoot() {
	if (process.env.P5_GLOBAL_ROOT) return process.env.P5_GLOBAL_ROOT;
	const npm = IS_WIN ? "npm.cmd" : "npm";
	return execFileSync(npm, ["root", "-g"], { encoding: "utf8", shell: IS_WIN }).trim();
}

/** The new build's CLI entry (cli.js of the globally installed @bastani/atomic), run with this node. */
export function newCli() {
	return process.env.P5_NEW_CLI || join(globalRoot(), "@bastani", "atomic", "dist", "cli.js");
}

export function oldCli() {
	return process.env.P5_OLD_CLI;
}

export function ms() {
	return Date.now();
}

export function log(file, line) {
	appendFileSync(file, `${line}\n`);
	console.log(line);
}

/** Runs node <cli> args; returns { rc, out, err, ms }. stdin closed unless input is given. */
export function runCli(cli, args, { cwd, env, timeoutMs = 300000, input } = {}) {
	const t0 = Date.now();
	const r = spawnSync(process.execPath, [cli, ...args], {
		cwd,
		env,
		encoding: "utf8",
		timeout: timeoutMs,
		input: input ?? "",
		maxBuffer: 64 * 1024 * 1024,
		windowsHide: true,
	});
	return { rc: r.status ?? (r.signal ? `signal:${r.signal}` : "error"), out: r.stdout ?? "", err: (r.stderr ?? "") + (r.error ? `\n[spawn error] ${r.error.message}` : ""), ms: Date.now() - t0 };
}

export function sh(cmd, args, opts = {}) {
	const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...opts });
	return { rc: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

export function firstJson(text) {
	const i = text.indexOf("{");
	if (i < 0) return undefined;
	for (let j = text.lastIndexOf("}"); j > i; j = text.lastIndexOf("}", j - 1)) {
		try {
			return JSON.parse(text.slice(i, j + 1));
		} catch {}
	}
	return undefined;
}

/** Lines that mention snapshots (what a user would read as a snapshot message). */
export function snapshotLines(text) {
	return text
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => /snapshot|older atomic|atomic 0\.10|saved files/i.test(l));
}

/** Environment for a cell: a fresh HOME (and USERPROFILE on Windows) and no inherited snapshot variables. */
export function cellEnv(home, extra = {}) {
	const env = { ...process.env };
	for (const k of Object.keys(env)) if (k.startsWith("ATOMIC_")) delete env[k];
	env.HOME = home;
	if (IS_WIN) env.USERPROFILE = home;
	env.NO_COLOR = "1";
	env.ATOMIC_TELEMETRY = "0";
	return { ...env, ...extra };
}

export function agentDirOf(home) {
	return join(home, ".atomic", "agent");
}

/** Writes the fake model config so CLI/RPC sessions talk to fakeai.mjs. */
export function writeFakeModel(agentDir, port, settings = {}) {
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "x", models: [{ id: "m1", name: "m1" }] } } }, null, 2));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1", ...settings }, null, 2));
}

export function readJson(p) {
	try {
		return JSON.parse(readFileSync(p, "utf8"));
	} catch {
		return undefined;
	}
}

export function gitInit(dir) {
	mkdirSync(dir, { recursive: true });
	const g = (...a) => execFileSync("git", a, { cwd: dir, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
	g("init", "-q", "-b", "main");
	g("config", "user.email", "p5@example.invalid");
	g("config", "user.name", "p5");
	g("config", "commit.gpgsign", "false");
	writeFileSync(join(dir, "a.txt"), "a\n");
	g("add", "-A");
	g("commit", "-q", "-m", "init");
}

/** Files under roots modified at or after sinceMs, excluding paths matching skip. */
export function newFiles(roots, sinceMs, skip = /$^/) {
	const hits = [];
	const walk = (d) => {
		let ents;
		try {
			ents = readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of ents) {
			const p = join(d, e.name);
			if (skip.test(p.split(sep).join("/"))) continue;
			let st;
			try {
				st = lstatSync(p);
			} catch {
				continue;
			}
			if (e.isDirectory() && !e.isSymbolicLink()) {
				if (st.mtimeMs >= sinceMs && /snapshot|bdiff|bases|images|save-tmp|pending/i.test(e.name)) hits.push(`${p}/`);
				walk(p);
			} else if (st.mtimeMs >= sinceMs || st.birthtimeMs >= sinceMs) hits.push(p);
		}
	};
	for (const r of roots) if (existsSync(r)) walk(r);
	return hits;
}

/** Counts snapshot-related session entries in every journal.sqlite under root. */
export async function dbScan(root) {
	const { DatabaseSync } = await import("node:sqlite");
	const dbs = [];
	const walk = (d, depth) => {
		if (depth > 6) return;
		let ents;
		try {
			ents = readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of ents) {
			const p = join(d, e.name);
			if (e.isDirectory() && !e.isSymbolicLink() && !/node_modules|snapshot-images|snapshot-bases|\.git$/.test(e.name)) walk(p, depth + 1);
			else if (e.name === "journal.sqlite") dbs.push(p);
		}
	};
	walk(root, 0);
	const out = {};
	for (const p of dbs) {
		const r = { legacy: 0, tombstones: 0, pointers: 0, sessions: 0, tables: 0, error: undefined };
		try {
			const db = new DatabaseSync(p, { readOnly: true });
			const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name);
			r.tables = tables.length;
			for (const t of tables) {
				if (/^session_sessions$/.test(t)) r.sessions = db.prepare(`SELECT count(*) AS n FROM "${t}"`).get().n;
				if (!/entries|chunks|records|rows/.test(t)) continue;
				for (const row of db.prepare(`SELECT * FROM "${t}"`).iterate()) {
					const s = Object.values(row)
						.map((v) => (v instanceof Uint8Array ? Buffer.from(v).toString("utf8") : String(v)))
						.join("\u0001");
					r.legacy += (s.match(/"worktree_snapshot"/g) || []).length;
					r.tombstones += (s.match(/"atomic\.snapshot\.removed"/g) || []).length;
					r.pointers += (s.match(/"atomic\.snapshot"/g) || []).length;
				}
			}
			db.close();
		} catch (e) {
			r.error = String(e).slice(0, 200);
		}
		out[relative(root, p) || p] = r;
	}
	return out;
}

function hashFile(p) {
	const h = createHash("sha256");
	const fd = openSync(p, "r");
	const buf = Buffer.alloc(8 * 1024 * 1024);
	try {
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			h.update(buf.subarray(0, n));
		}
	} finally {
		closeSync(fd);
	}
	return h.digest("hex");
}

/** Tree digest: per entry type, size, sha256, posix mode (not on Windows), symlink target. */
export function digestTree(root, { skip = /^(\.git\/(index|FETCH_HEAD|ORIG_HEAD|logs\/|objects\/info\/|hooks\/)|System Volume Information|\$RECYCLE\.BIN|\.fseventsd|\.Spotlight-V100|\.Trashes|lost\+found|\.atomic-)/ } = {}) {
	const lines = [];
	const walk = (d) => {
		for (const name of readdirSync(d).sort()) {
			const p = join(d, name);
			const rel = relative(root, p).split(sep).join("/");
			if (skip.test(rel) || skip.test(`${rel}/`)) continue;
			const st = lstatSync(p);
			const mode = IS_WIN ? "" : (st.mode & 0o7777).toString(8);
			if (st.isSymbolicLink()) lines.push(`${rel}|L|${readlinkSync(p)}`);
			else if (st.isDirectory()) {
				lines.push(`${rel}|D|${mode}`);
				walk(p);
			} else if (st.isFile()) lines.push(`${rel}|F|${mode}|${st.size}|${hashFile(p)}`);
			else lines.push(`${rel}|O|${mode}`);
		}
	};
	walk(root);
	return { count: lines.length, sha256: createHash("sha256").update(lines.join("\n")).digest("hex"), lines };
}

export function diffDigests(a, b, max = 20) {
	const sa = new Set(a.lines);
	const sb = new Set(b.lines);
	return { onlyA: a.lines.filter((l) => !sb.has(l)).slice(0, max), onlyB: b.lines.filter((l) => !sa.has(l)).slice(0, max) };
}

export function gitState(dir) {
	const g = (...a) => {
		try {
			return execFileSync("git", ["-c", `safe.directory=*`, ...a], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
		} catch (e) {
			return `ERR ${String(e.stderr || e.message).trim().slice(0, 200)}`;
		}
	};
	return { head: g("rev-parse", "HEAD"), status: g("status", "--porcelain=v1", "--untracked-files=all", "--ignored").split("\n").sort().join("\n") };
}

/** Starts fakeai.mjs on port; returns a stop function. */
export function startFakeAi(here, port, logFile) {
	const p = spawn(process.execPath, [join(here, "fakeai.mjs"), String(port), logFile], { stdio: "ignore", detached: false, windowsHide: true });
	return () => {
		try {
			p.kill();
		} catch {}
	};
}

/** Detaches a worktree the way an SDK host's release save does (session.close({ snapshots: "save" })). */
export function releaseWorktree(cwd, env) {
	const code = `const { saveSnapshot } = await import(${JSON.stringify(pathToFileURL(join(globalRoot(), "@bastani", "atomic", "dist", "index.js")).href)}); const r = await saveSnapshot({ cwd: ${JSON.stringify(cwd)}, reason: "release" }); console.log(JSON.stringify({ saved: r.saved, generation: r.generation, unchanged: r.unchanged, code: r.error?.code, message: r.error?.message }));`;
	const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: dirname(cwd), env, encoding: "utf8", timeout: 900000, windowsHide: true });
	return (r.stdout || r.stderr || "").trim().slice(-600);
}

export async function sleep(msDelay) {
	await new Promise((r) => setTimeout(r, msDelay));
}

export { homedir, join, existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync };
