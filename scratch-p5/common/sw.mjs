// sw.mjs PHASE CONFIG.json : sleep on machine A, wake on machine B (fresh agent dir and base cache), back to A.
// PHASE sleep: on + base create + init --worktree + gen-1 workload + save; writes <out>/sw-<label>-gen1.json.
// PHASE wake:  restore gen 1 into a fresh folder, compare with gen1.json, gen-2 workload + save; writes gen2.json.
// PHASE wake2: restore gen 2 into a fresh folder on A, compare with gen2.json.
// CONFIG: { label, root, out, storage, settings{imageDir,baseCacheDir,...}, env{}, prepCommands[[...]], repo, ref, home }
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IS_WIN, agentDirOf, cellEnv, diffDigests, digestTree, firstJson, gitState, log, mkdirSync, newCli, readJson, runCli } from "./lib.mjs";

const [phase, cfgPath] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
const cli = newCli();
const home = cfg.home ?? join(cfg.root, `home-${phase === "wake" ? "B" : "A"}`);
const env = cellEnv(home, cfg.env ?? {});
const ag = agentDirOf(home);
const L = (s) => log(join(cfg.out, `sw-${cfg.label}.log`), s);
const J = (o) => log(join(cfg.out, `sw-${cfg.label}.jsonl`), JSON.stringify(o));
const A = (args, timeoutMs = 1800000) => {
	const r = runCli(cli, args, { cwd: cfg.root, env, timeoutMs });
	const j = firstJson(r.out) ?? firstJson(r.err);
	J({ label: cfg.label, phase, step: args.slice(0, 2).join(" "), rc: r.rc, ms: r.ms, json: j && JSON.stringify(j).slice(0, 1500), text: j ? undefined : (r.out + r.err).trim().slice(-800) });
	return { ...r, j };
};

function workload(w, gen) {
	const p = (n) => join(w, n);
	const readme = ["README.md", "readme.md", "Readme.md"].find((n) => {
		try {
			readFileSync(p(n));
			return true;
		} catch {
			return false;
		}
	}) ?? "README.md";
	appendFileSync(p(readme), `edit gen ${gen} ${Date.now()}\n`);
	writeFileSync(p(`odd-${gen}.bin`), Buffer.alloc(4097, 120));
	writeFileSync(p(`empty-${gen}`), "");
	writeFileSync(p(`rand3m-${gen}.bin`), randomBytes(3 * 1024 * 1024));
	mkdirSync(p(`node_modules/p5-${gen}/sub`), { recursive: true });
	for (let i = 0; i < 200; i++) writeFileSync(p(`node_modules/p5-${gen}/sub/a${i}.js`), `artifact ${gen} ${i}\n`);
	writeFileSync(p(`node_modules/p5-${gen}/big.bin`), randomBytes(32 * 1024 * 1024));
	writeFileSync(p(`run-${gen}.sh`), "#!/bin/sh\necho hi\n");
	if (!IS_WIN) {
		chmodSync(p(`run-${gen}.sh`), 0o755);
		symlinkSync(readme, p(`link-${gen}`));
		symlinkSync(`missing-target-${gen}`, p(`dangling-${gen}`));
	}
	if (gen === 2) {
		try {
			unlinkSync(p("odd-1.bin"));
		} catch {}
		if (!IS_WIN) chmodSync(p("run-1.sh"), 0o644);
	}
	const g = (...a) => execFileSync("git", ["-c", "safe.directory=*", "-c", "user.email=p5@example.invalid", "-c", "user.name=p5", "-c", "commit.gpgsign=false", ...a], { cwd: w, stdio: ["ignore", "pipe", "pipe"] });
	g("add", "-A");
	g("commit", "-qm", `unpushed ${gen}`);
	writeFileSync(p(`dirty-${gen}.txt`), `uncommitted ${gen}\n`);
}

function record(w, gen, chain, extra = {}) {
	const d = digestTree(w);
	const g = gitState(w);
	const f = join(cfg.out, `sw-${cfg.label}-gen${gen}.json`);
	writeFileSync(f, JSON.stringify({ label: cfg.label, gen, chain, digest: d, git: g, host: process.env.HOSTNAME ?? "", ...extra }));
	L(`recorded gen ${gen}: ${d.count} entries sha ${d.sha256.slice(0, 16)} head ${g.head.slice(0, 12)} -> ${f}`);
}

function compare(w, gen) {
	const want = JSON.parse(readFileSync(join(cfg.out, `sw-${cfg.label}-gen${gen}.json`), "utf8"));
	const got = digestTree(w);
	const g = gitState(w);
	const same = got.sha256 === want.digest.sha256;
	const res = { label: cfg.label, phase, step: `compare gen ${gen}`, treeEqual: same, entries: `${want.digest.count}/${got.count}`, gitHeadEqual: g.head === want.git.head, gitStatusEqual: g.status === want.git.status, diff: same ? undefined : diffDigests(want.digest, got) };
	J(res);
	L(`${same && res.gitHeadEqual && res.gitStatusEqual ? "PASS" : "FAIL"} ${cfg.label} wake gen ${gen}: tree ${same ? "equal" : "DIFFERENT"} (${res.entries}) git head ${res.gitHeadEqual ? "=" : "!="} status ${res.gitStatusEqual ? "=" : "!="}`);
	return want.chain;
}

mkdirSync(cfg.root, { recursive: true });
mkdirSync(ag, { recursive: true });
if (phase === "sleep") {
	rmSync(home, { recursive: true, force: true });
	mkdirSync(ag, { recursive: true });
}
const settings = readJson(join(ag, "settings.json")) ?? {};
settings.snapshots = { ...(settings.snapshots ?? {}), ...(cfg.settings ?? {}) };
writeFileSync(join(ag, "settings.json"), JSON.stringify(settings, null, 2));
for (const c of cfg.prepCommands ?? []) A(c, 600000);
A(["snapshots", "on", "--storage", cfg.storage]);
A(["snapshots", "status", "--check"]);

if (phase === "sleep") {
	const W = join(cfg.root, "wt-A1");
	const b = A(["snapshots", "base", "create", "--repo", cfg.repo, "--ref", cfg.ref ?? "main", "--json"]);
	const baseId = b.j?.base?.baseId ?? b.j?.baseId;
	const ini = A(["snapshots", "init", "--base", String(baseId), "--worktree", W, "--json"]);
	if (ini.rc !== 0) {
		L(`FAIL ${cfg.label} init rc=${ini.rc}`);
		process.exit(1);
	}
	workload(W, 1);
	const s = A(["snapshots", "status", "--worktree", W, "--json"]);
	const chain = s.j?.chain;
	record(W, 1, chain, { baseId });
	const sv = A(["snapshots", "save", "--worktree", W, "--json"]);
	L(`${sv.rc === 0 && sv.j?.saved !== false ? "ok" : "FAIL"} ${cfg.label} sleep save rc=${sv.rc} ms=${sv.ms} saved=${sv.j?.saved} gen=${sv.j?.generation} uploaded=${sv.j?.uploadedBytes} engine=${sv.j?.engine} chain=${chain}`);
	const after = A(["snapshots", "status", "--worktree", W, "--json"]);
	L(`after sleep save: mounted/entries=${(() => { try { return readFileSync(join(W, `dirty-1.txt`), "utf8").trim(); } catch { return "worktree files not visible"; } })()} head=${JSON.stringify(after.j?.last ?? after.j?.head ?? null).slice(0, 200)}`);
} else if (phase === "wake") {
	const W2 = join(cfg.root, "wt-B1");
	rmSync(W2, { recursive: true, force: true });
	const chain = JSON.parse(readFileSync(join(cfg.out, `sw-${cfg.label}-gen1.json`), "utf8")).chain;
	const r = A(["snapshots", "restore", "--chain", chain, "--into", W2, "--json"]);
	L(`${r.rc === 0 ? "ok" : "FAIL"} ${cfg.label} wake restore rc=${r.rc} ms=${r.ms} gen=${r.j?.generation} status=${r.j?.status}`);
	compare(W2, 1);
	workload(W2, 2);
	record(W2, 2, chain);
	const sv = A(["snapshots", "save", "--worktree", W2, "--json"]);
	L(`${sv.rc === 0 && sv.j?.saved !== false ? "ok" : "FAIL"} ${cfg.label} gen2 save on B rc=${sv.rc} ms=${sv.ms} gen=${sv.j?.generation} uploaded=${sv.j?.uploadedBytes}`);
} else if (phase === "wake2") {
	// Wake back on A in place: restore gen 2 into A's own worktree folder (still attached at gen 1, no unsaved edits).
	const W3 = join(cfg.root, "wt-A1");
	const chain = JSON.parse(readFileSync(join(cfg.out, `sw-${cfg.label}-gen2.json`), "utf8")).chain;
	const r = A(["snapshots", "restore", "--chain", chain, "--into", W3, "--json"]);
	L(`${r.rc === 0 ? "ok" : "FAIL"} ${cfg.label} wake2 restore rc=${r.rc} ms=${r.ms} gen=${r.j?.generation}`);
	compare(W3, 2);
}
L(`SW_DONE ${cfg.label} ${phase}`);
process.exit(0);
