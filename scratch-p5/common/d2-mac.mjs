// Snapshot round trip on macOS: save generations of random worktrees, then restore every generation into a new
// folder and compare it with a listing of the worktree taken when it was saved.
// Usage: node d2-mac.mjs ROOT OUT_JSONL MINUTES
//   Runs D2_WORKERS (default 3) workers in parallel, each in its own folder under ROOT, for MINUTES, and writes one
//   JSON line per worktree to OUT_JSONL. The CLI is $ATOMIC_CLI, else the global npm install's cli.js, else `atomic`.
//   D2_GENS sets the generations saved per worktree (default 3).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const [ROOT_ARG, OUT_ARG, MINUTES] = process.argv.slice(2);
const CHILD = process.env.D2_CHILD;
if (CHILD === undefined) {
	const workers = Number(process.env.D2_WORKERS ?? "3");
	// Self-check first: one worktree per kind of planted damage to a restored folder; each must be reported.
	await new Promise((resolve) => {
		const c = spawn(process.execPath, [fileURLToPath(import.meta.url), ROOT_ARG, OUT_ARG, MINUTES], {
			env: { ...process.env, D2_CHILD: "check" },
			stdio: ["ignore", "inherit", "inherit"],
		});
		c.on("exit", resolve);
	});
	const checks = fs.existsSync(`${OUT_ARG}.wcheck`) ? fs.readFileSync(`${OUT_ARG}.wcheck`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.selfcheck) : [];
	console.log(`self-check: ${checks.filter((r) => r.caught).length} of ${checks.length} planted differences reported (${checks.map((r) => `${r.selfcheck}=${r.caught}`).join(", ")})`);
	const outs = [`${OUT_ARG}.wcheck`];
	const children = [];
	for (let i = 0; i < workers; i++) {
		const out = `${OUT_ARG}.w${i}`;
		outs.push(out);
		children.push(new Promise((resolve) => {
			const c = spawn(process.execPath, [fileURLToPath(import.meta.url), ROOT_ARG, OUT_ARG, MINUTES], {
				env: { ...process.env, D2_CHILD: String(i) },
				stdio: ["ignore", "inherit", "inherit"],
			});
			c.on("exit", resolve);
		}));
	}
	await Promise.all(children);
	fs.writeFileSync(OUT_ARG, outs.filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, "utf8")).join(""));
	for (const f of outs) fs.rmSync(f, { force: true });
	const rows = fs.readFileSync(OUT_ARG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
	const runs = rows.filter((r) => !r.setup && !r.selfcheck);
	const findings = runs.flatMap((r) => r.findings ?? []);
	console.log(`worktrees ${runs.length}, generations ${runs.reduce((n, r) => n + (r.gens?.length ?? 0), 0)}, findings ${findings.length}, crashes ${runs.filter((r) => r.crash).length}`);
	process.exit(0);
}

function resolveCli() {
	if (process.env.ATOMIC_CLI) return process.env.ATOMIC_CLI;
	try {
		const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
		const js = path.join(root, "@bastani", "atomic", "dist", "cli.js");
		if (fs.existsSync(js)) return js;
	} catch { /* fall back to PATH */ }
	return "atomic";
}

const CLI = resolveCli();
const ROOT0 = ROOT_ARG;
const W = `w${CHILD}`;
const START = CHILD === "check" ? 6900000 : 7000000 + Number(CHILD) * 100000;
const COUNT = 100000;
const OUT = `${OUT_ARG}.w${CHILD}`;
const DEADLINE = Date.now() + Number(MINUTES) * 60_000;
const GENS = Number(process.env.D2_GENS ?? "3");
const ROOT = path.join(ROOT0, `d2-${W}-${process.pid}`);
const HOME = path.join(ROOT, "home");
const STORE = path.join(ROOT, "store");

function rng(seed) {
	let s = (seed >>> 0) || 1;
	return () => {
		s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
		return s / 4294967296;
	};
}

function run(cmd, args) {
	return spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28 });
}

function at(args) {
	const env = { ...process.env, HOME, NO_COLOR: "1", CI: "1", ATOMIC_NO_UPDATE_CHECK: "1" };
	const [cmd, pre] = CLI.endsWith(".js") ? [process.execPath, [CLI]] : [CLI, []];
	const p = spawnSync(cmd, [...pre, ...args], { encoding: "utf8", cwd: ROOT, env, maxBuffer: 1 << 26, timeout: 900_000 });
	return [p.status ?? -1, p.stdout ?? "", p.stderr ?? ""];
}

function detachAll(dir) {
	if (process.platform === "linux") {
		const mounts = fs.readFileSync("/proc/mounts", "utf8").split("\n").map((l) => l.split(" ")[1]).filter((m) => m?.startsWith(dir));
		for (const m of mounts.sort().reverse()) run("sudo", ["umount", "-l", m]);
		return;
	}
	const info = run("hdiutil", ["info"]).stdout ?? "";
	for (const line of info.split("\n")) {
		const m = /\t(\/.*)$/.exec(line);
		if (m && m[1].startsWith(dir)) run("hdiutil", ["detach", "-force", m[1]]);
	}
}

function setup() {
	if (fs.existsSync(ROOT)) {
		detachAll(ROOT);
		fs.rmSync(ROOT, { recursive: true, force: true });
	}
	for (const d of [ROOT, HOME, STORE, path.join(ROOT, "img"), path.join(ROOT, "bases"), path.join(ROOT, "work")]) {
		fs.mkdirSync(d, { recursive: true });
		fs.chmodSync(d, 0o700);
	}
	const agentDir = path.join(HOME, ".atomic", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "settings.json"),
		JSON.stringify({
			snapshots: { on: true, storage: `file://${STORE}`, imageDir: path.join(ROOT, "img"), baseCacheDir: path.join(ROOT, "bases") },
		}),
	);
	const repo = path.join(ROOT, "repo");
	fs.mkdirSync(repo, { recursive: true });
	const next = rng(12345);
	for (let i = 0; i < 30; i++) {
		const p = path.join(repo, "src", `m${i % 5}`, `f${i}.txt`);
		fs.mkdirSync(path.dirname(p), { recursive: true });
		fs.writeFileSync(p, randomBytes(Math.floor(next() * 40000)));
	}
	fs.symlinkSync("src/m0/f0.txt", path.join(repo, "link0"));
	fs.chmodSync(path.join(repo, "src/m1/f1.txt"), 0o755);
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
	execFileSync("git", ["add", "-A"], { cwd: repo });
	execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base"], { cwd: repo });
	const [c, o, e] = at(["snapshots", "base", "create", "--repo", repo, "--ref", "main", "--json"]);
	const m = /"(base-[0-9a-f]{8,})"/.exec(o) ?? /(base-[0-9a-f]{8,})/.exec(o + e);
	return [m?.[1], [c, o.slice(0, 600), e.slice(-1500)]];
}

const SKIP = /^(\.Spotlight-V100|\.fseventsd|\.Trashes|\.DS_Store)(\/|$)/;

function manifest(root) {
	const out = {};
	const inodes = new Map();
	const walk = (dir) => {
		for (const name of fs.readdirSync(dir).sort()) {
			const p = path.join(dir, name);
			const rel = path.relative(root, p);
			if (SKIP.test(rel)) continue;
			const st = fs.lstatSync(p, { bigint: true });
			const e = { mode: (Number(st.mode) & 0o7777).toString(8), mtime: String(st.mtimeNs), flags: undefined };
			if (st.isSymbolicLink()) { e.t = "l"; e.to = fs.readlinkSync(p); delete e.mode; }
			else if (st.isDirectory()) { e.t = "d"; delete e.mtime; walk(p); }
			else {
				e.t = "f"; e.size = String(st.size);
				e.sha = createHash("sha256").update(fs.readFileSync(p)).digest("hex");
				if (st.nlink > 1n) { const k = String(st.ino); if (!inodes.has(k)) inodes.set(k, rel); e.link = inodes.get(k); }
			}
			delete e.flags;
			out[rel] = e;
		}
	};
	walk(root);
	// File flags (hidden, uchg) and extended attributes, read with the system tools.
	const flags = run("/bin/ls", ["-lRO", root]).stdout ?? "";
	let dir = root;
	for (const line of flags.split("\n")) {
		if (line.endsWith(":") && line.startsWith("/")) { dir = line.slice(0, -1); continue; }
		const m = /^[-dl][^\s]*\s+\d+\s+\S+\s+\S+\s+(\S+)\s+\d+\s+\S+\s+\d+\s+[\d:]+\s+(.*)$/.exec(line);
		if (!m) continue;
		const name = m[2].replace(/ -> .*$/, "");
		const rel = path.relative(root, path.join(dir, name));
		if (out[rel] && m[1] !== "-") out[rel].flags = m[1];
	}
	const xa = run("xattr", ["-r", "-s", "-l", "-x", root]).stdout ?? "";
	const byPath = new Map();
	let cur;
	for (const line of xa.split("\n")) {
		const m = /^(\/.+?): ([^:\s][^:]*):\s*$/.exec(line) ?? /^(\/.+?): ([^:\s][^:]*):/.exec(line);
		if (m && fs.existsSync(m[1])) { cur = path.relative(root, m[1]); byPath.set(cur, (byPath.get(cur) ?? "") + `${m[2]};`); continue; }
		if (cur !== undefined) byPath.set(cur, (byPath.get(cur) ?? "") + line.trim());
	}
	for (const [rel, text] of byPath) {
		if (out[rel]) out[rel].xattrs = createHash("sha256").update(text).digest("hex").slice(0, 16);
	}
	return out;
}

function churn(next, wt, gen) {
	const names = ["a", "b", "ünï", "日本", "sp ace", "x".repeat(100), ".hidden", "-dash", "e\u0301", "Camel"];
	const files = [];
	const collect = (d) => {
		for (const n of fs.readdirSync(d)) {
			const p = path.join(d, n);
			if (n === ".git" || SKIP.test(n)) continue;
			const st = fs.lstatSync(p);
			if (st.isDirectory()) collect(p);
			else if (st.isFile()) files.push(p);
		}
	};
	collect(wt);
	const pick = () => files[Math.floor(next() * files.length)];
	const kinds = ["new", "new", "big", "append", "overwrite", "delete", "rename", "readonly", "hidden", "symlink", "hardlink", "xattr", "mkdir", "empty", "deep", "truncate", "exec", "sparse"];
	for (let i = 0, n = 1 + Math.floor(next() * 20); i < n; i++) {
		const k = kinds[Math.floor(next() * kinds.length)];
		try {
			if (k === "new" || k === "big" || k === "empty" || files.length === 0) {
				const d = path.join(wt, ["", "src", "out", "node_modules/pkg", names[Math.floor(next() * names.length)]][Math.floor(next() * 5)]);
				fs.mkdirSync(d, { recursive: true });
				const p = path.join(d, names[Math.floor(next() * names.length)] + Math.floor(next() * 999));
				fs.writeFileSync(p, k === "empty" ? Buffer.alloc(0) : randomBytes(k === "big" ? (1 << 20) + Math.floor(next() * (16 << 20)) : Math.floor(next() * 300000)));
				files.push(p);
			} else if (k === "append") fs.appendFileSync(pick(), randomBytes(1 + Math.floor(next() * 200000)));
			else if (k === "overwrite") { const p = pick(); const fd = fs.openSync(p, "r+"); fs.writeSync(fd, randomBytes(1 + Math.floor(next() * 50000)), 0, undefined, Math.floor(next() * (fs.statSync(p).size + 1))); fs.closeSync(fd); }
			else if (k === "truncate") { const p = pick(); fs.truncateSync(p, Math.floor(next() * (fs.statSync(p).size + 3_000_000))); }
			else if (k === "sparse") { const p = path.join(wt, `sparse${gen}-${Math.floor(next() * 99)}`); const fd = fs.openSync(p, "w"); fs.writeSync(fd, randomBytes(4096), 0, 4096, Math.floor(next() * (64 << 20))); fs.closeSync(fd); files.push(p); }
			else if (k === "delete") { const p = pick(); fs.chmodSync(p, 0o666); fs.rmSync(p); files.splice(files.indexOf(p), 1); }
			else if (k === "rename") { const p = pick(); fs.renameSync(p, `${p}.r${gen}`); files.splice(files.indexOf(p), 1, `${p}.r${gen}`); }
			else if (k === "readonly") fs.chmodSync(pick(), 0o444);
			else if (k === "exec") fs.chmodSync(pick(), 0o755);
			else if (k === "hidden") run("chflags", ["hidden", pick()]);
			else if (k === "symlink") { const t = pick(); fs.symlinkSync(next() < 0.5 ? path.relative(wt, t) : t, path.join(wt, `ln${gen}-${Math.floor(next() * 999)}`)); }
			else if (k === "hardlink") fs.linkSync(pick(), path.join(wt, `hl${gen}-${Math.floor(next() * 9999)}`));
			else if (k === "xattr") run("xattr", ["-w", `com.example.t${Math.floor(next() * 3)}`, randomBytes(1 + Math.floor(next() * 200)).toString("hex"), pick()]);
			else if (k === "mkdir") fs.mkdirSync(path.join(wt, `emptydir${gen}`, `sub${Math.floor(next() * 9)}`), { recursive: true });
			else if (k === "deep") { const p = path.join(wt, ...Array.from({ length: 5 + Math.floor(next() * 20) }, (_, j) => `d${j}`)); fs.mkdirSync(p, { recursive: true }); fs.writeFileSync(path.join(p, "leaf"), "x"); }
		} catch { /* keep going */ }
	}
}

function diff(a, b) {
	const out = [];
	for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
		if (!(k in a)) out.push(["extra", k]);
		else if (!(k in b)) out.push(["missing", k]);
		else if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
			const f = [...new Set([...Object.keys(a[k]), ...Object.keys(b[k])])].filter((x) => JSON.stringify(a[k][x]) !== JSON.stringify(b[k][x]));
			out.push(["differs", k, f, Object.fromEntries(f.filter((x) => x !== "sha").map((x) => [x, [a[k][x], b[k][x]]]))]);
		}
	}
	return out;
}

function find(j, key) {
	if (j && typeof j === "object") {
		if (key in j) return j[key];
		for (const v of Object.values(j)) { const r = find(v, key); if (r !== undefined) return r; }
	}
	return undefined;
}

function cleanup() {
	detachAll(path.join(ROOT, "work"));
	for (const d of fs.readdirSync(path.join(ROOT, "work"))) fs.rmSync(path.join(ROOT, "work", d), { recursive: true, force: true });
	for (const d of fs.readdirSync(path.join(ROOT, "img"))) if (!d.endsWith(".json")) fs.rmSync(path.join(ROOT, "img", d), { recursive: true, force: true });
}

function damage(kind, dir) {
	const files = [];
	const collect = (d) => { for (const n of fs.readdirSync(d).sort()) { const p = path.join(d, n); if (n === ".git" || SKIP.test(n)) continue; const st = fs.lstatSync(p); if (st.isDirectory()) collect(p); else if (st.isFile() && st.size > 0) files.push(p); } };
	collect(dir);
	const f = files[0];
	if (kind === "byte") { const fd = fs.openSync(f, "r+"); const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, 0); b[0] ^= 0xff; fs.writeSync(fd, b, 0, 1, 0); fs.closeSync(fd); }
	else if (kind === "mode") fs.chmodSync(f, 0o751);
	else if (kind === "delete") fs.rmSync(f);
	else if (kind === "extra") fs.symlinkSync("nowhere", path.join(dir, "planted-link"));
	else if (kind === "xattr") run("xattr", ["-w", "com.example.planted", "1", f]);
	else if (kind === "flags") run("chflags", ["hidden", f]);
}

function one(seed, base, plant) {
	const next = rng(seed);
	const res = { seed, steps: [], findings: [], gens: [] };
	const wt = path.join(ROOT, "work", `wt${seed}`);
	const step = (name, r) => { res.steps.push([name, r[0], r[0] ? r[1].slice(-6000) : r[1].slice(-300), r[2].slice(-2000)]); return r; };
	let [c, o, e] = step("init", at(["snapshots", "init", "--base", base, "--worktree", wt, "--json"]));
	if (c) { res.findings.push({ kind: "init_failed", err: (o + e).slice(-600) }); return res; }
	const mans = {};
	let chain;
	const saved = {};
	for (let g = 1; g <= GENS; g++) {
		churn(next, wt, g);
		mans[g] = manifest(wt);
		[c, o, e] = step(`save${g}`, at(["snapshots", "save", "--worktree", wt, "--json"]));
		let j;
		try { j = JSON.parse(o); } catch { j = undefined; }
		if (c || !j) { res.findings.push({ kind: "save_failed", gen: g, err: (o + e).slice(-600) }); return res; }
		chain = find(j, "chain");
		saved[g] = find(j, "generation");
		res.gens.push([g, saved[g], find(j, "unchanged"), find(j, "engine")]);
		const d = diff(mans[g], manifest(wt));
		if (d.length) res.findings.push({ kind: "save_changed_worktree", gen: g, diff: d.slice(0, 10) });
	}
	run("hdiutil", ["detach", wt]);
	const rh = path.join(ROOT, "work", `rh${seed}`);
	[c, o, e] = step("restore-head", at(["snapshots", "restore", "--chain", chain, "--into", rh, "--json"]));
	if (c) res.findings.push({ kind: "restore_head_failed", err: (o + e).slice(-600) });
	else { const d = diff(mans[GENS], manifest(rh)); if (d.length) res.findings.push({ kind: "restore_head_mismatch", n: d.length, diff: d.slice(0, 12) }); }
	for (let g = 1; g <= GENS; g++) {
		const rf = path.join(ROOT, "work", `rf${seed}-${g}`);
		[c, o, e] = step(`fork${g}`, at(["snapshots", "fork", "--from-chain", chain, "--generation", String(saved[g]), "--chain", `f${seed}x${g}`, "--into", rf, "--json"]));
		if (c) { res.findings.push({ kind: "fork_failed", gen: g, err: (o + e).slice(-600) }); continue; }
		if (plant && g === 1) damage(plant, rf);
		const d = diff(mans[g], manifest(rf));
		if (d.length) res.findings.push({ kind: "fork_restore_mismatch", gen: g, n: d.length, diff: d.slice(0, 12) });
	}
	return res;
}

const [base, info] = setup();
fs.appendFileSync(OUT, `${JSON.stringify({ setup: true, base, info })}\n`);
if (base && CHILD === "check") {
	const kinds = ["byte", "mode", "delete", "extra", ...(process.platform === "darwin" ? ["xattr", "flags"] : [])];
	kinds.forEach((kind, i) => {
		let r;
		try { r = one(START + i, base, kind); } catch (err) { r = { crash: String(err?.stack ?? err).slice(0, 800) }; }
		const caught = (r.findings ?? []).some((f) => f.kind === "fork_restore_mismatch" && f.gen === 1);
		fs.appendFileSync(OUT, `${JSON.stringify({ selfcheck: kind, caught, findings: (r.findings ?? []).map((f) => f.kind), crash: r.crash })}\n`);
		try { cleanup(); } catch { /* next */ }
	});
} else if (base) {
	for (let seed = Number(START); seed < Number(START) + Number(COUNT) && Date.now() < DEADLINE; seed++) {
		const t = Date.now();
		let r;
		try { r = one(seed, base); } catch (err) { r = { seed, crash: String(err?.stack ?? err).slice(0, 800) }; }
		r.secs = (Date.now() - t) / 1000;
		fs.appendFileSync(OUT, `${JSON.stringify(r)}\n`);
		try { cleanup(); } catch { /* next seed */ }
	}
}
