// full.mjs CONFIG.json : full-disk cells. Each must end with a plain error (or success), no advanced or torn head, a
// usable worktree once space is back, a next save that works, and a restore elsewhere equal to the worktree.
// CONFIG: { label, root, out, storage, settings{}, env{}, prepCommands[[...]], repo, ref,
//   cells: { hostFull?: { smallDir }, wtFull?: { imageSizeBytes }, storeFull?: { storeDir } }, reserveMB }
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, rmSync, statfsSync, truncateSync, unlinkSync, writeFileSync, writeSync, fsyncSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { IS_WIN, agentDirOf, cellEnv, diffDigests, digestTree, firstJson, log, mkdirSync, newCli, releaseWorktree, runCli, sleep } from "./lib.mjs";

const cfg = JSON.parse(readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, ""));
const only = process.argv[3];
const cli = newCli();
const L = (s) => log(join(cfg.out, `full-${cfg.label}.log`), s);
const J = (o) => log(join(cfg.out, `full-${cfg.label}.jsonl`), JSON.stringify(o));

function mk(cell, name, snap) {
	const home = join(cfg.root, cell, name);
	rmSync(home, { recursive: true, force: true });
	const ag = agentDirOf(home);
	mkdirSync(ag, { recursive: true });
	writeFileSync(join(ag, "settings.json"), JSON.stringify({ snapshots: { on: true, ...snap } }, null, 2));
	const env = cellEnv(home, cfg.env ?? {});
	const f = (args, t = 1800000) => {
		const r = runCli(cli, args, { cwd: join(cfg.root, cell), env, timeoutMs: t });
		const j = firstJson(r.out) ?? firstJson(r.err);
		J({ label: cfg.label, cell, home: name, step: args.slice(0, 2).join(" "), rc: r.rc, ms: r.ms, json: j && JSON.stringify(j).slice(0, 1200), text: j ? undefined : (r.out + r.err).trim().slice(-700) });
		return { ...r, j };
	};
	for (const c of cfg.prepCommands ?? []) f(c, 600000);
	return f;
}

/** Writes random data into dir/name until `bytes` written or the disk refuses; returns { written, error }. */
function writeData(path, bytes) {
	let written = 0;
	let error;
	let fd;
	try {
		fd = openSync(path, "w");
		while (written < bytes) {
			const n = Math.min(8 * 1024 * 1024, bytes - written);
			writeSync(fd, randomBytes(n));
			written += n;
		}
		fsyncSync(fd);
	} catch (e) {
		error = `${e.code ?? ""} ${e.message}`.slice(0, 200);
	} finally {
		if (fd !== undefined)
			try {
				closeSync(fd);
			} catch (e) {
				error = error ?? `close ${e.code}`;
			}
	}
	return { written, error };
}

function freeMB(dir) {
	try {
		const s = statfsSync(dir);
		return Math.round((s.bavail * s.bsize) / 1048576);
	} catch (e) {
		return `ERR ${e.code}`;
	}
}

function lastGen(f, W) {
	const s = f(["snapshots", "status", "--worktree", W, "--json"]);
	return { gen: s.j?.last?.generation, chain: s.j?.chain, saved: s.j?.saved, active: s.j?.active };
}

function compareRestore(cell, W, chain, snapB) {
	let a0;
	try {
		a0 = digestTree(W);
	} catch (e) {
		return { restoreRc: "skipped", error: `worktree unreadable: ${e.code}` };
	}
	if (IS_WIN) releaseWorktree(W, cellEnv(join(cfg.root, cell, "home-A"), cfg.env ?? {}));
	const B = mk(cell, "home-B", snapB);
	const W2 = join(cfg.root, cell, "wt-B");
	const r = B(["snapshots", "restore", "--chain", String(chain), "--into", W2, "--json"]);
	if (r.rc !== 0) return { restoreRc: r.rc, code: r.j?.error?.code ?? r.j?.code };
	const a = a0;
	const b = digestTree(W2);
	return { restoreRc: 0, generation: r.j?.generation, treeEqual: a.sha256 === b.sha256, diff: a.sha256 === b.sha256 ? undefined : diffDigests(a, b, 10) };
}

async function setup(cell, snap) {
	mkdirSync(join(cfg.root, cell), { recursive: true });
	const A = mk(cell, "home-A", snap);
	const W = join(cfg.root, cell, "wt-A");
	const b = A(["snapshots", "base", "create", "--repo", cfg.repo, "--ref", cfg.ref ?? "main", "--json"]);
	const baseId = b.j?.base?.baseId ?? b.j?.baseId;
	const ini = A(["snapshots", "init", "--base", String(baseId), "--worktree", W, "--json"]);
	if (ini.rc !== 0) {
		L(`${cell}: SETUP FAILED base ${b.rc} ${JSON.stringify(b.j).slice(0, 300)} init ${ini.rc} ${JSON.stringify(ini.j).slice(0, 300)}`);
		return undefined;
	}
	writeFileSync(join(W, "before.bin"), randomBytes(1024 * 1024));
	const s1 = A(["snapshots", "save", "--worktree", W, "--json"]);
	const g = lastGen(A, W);
	L(`${cell}: base ${b.rc} init ${ini.rc} save1 rc=${s1.rc} saved=${s1.j?.saved} gen=${g.gen} chain=${g.chain}`);
	return { A, W, g };
}

const reserve = (cfg.reserveMB ?? 32) * 1048576;

if (cfg.cells.hostFull && (!only || only === "hostFull")) await (async () => {
	const cell = "hostFull";
	const small = cfg.cells.hostFull.smallDir;
	const snap = { storage: cfg.storage, ...cfg.settings, imageDir: join(small, "images"), baseCacheDir: join(small, "bases"), imageSizeBytes: cfg.cells.hostFull.imageSizeBytes ?? 4294967296 };
	const su = await setup(cell, snap);
	if (!su) return J({ label: cfg.label, cell, verdict: "SETUP-FAILED" });
	const { A, W, g } = su;
	const filler = join(small, "p5-filler.bin");
	const fill = writeData(filler, 1024 ** 4);
	truncateSync(filler, Math.max(0, fill.written - reserve));
	const freeBefore = freeMB(small);
	const big = writeData(join(W, "after-full.bin"), 512 * 1048576);
	const res = { label: cfg.label, cell, freeMBAfterFill: freeBefore, fillError: fill.error, worktreeWrite: big, freeMBAfterWrite: freeMB(small) };
	const s2 = A(["snapshots", "save", "--worktree", W, "--json"]);
	res.saveWhileFull = { rc: s2.rc, saved: s2.j?.saved, code: s2.j?.error?.code ?? s2.j?.code, message: String(s2.j?.error?.message ?? s2.j?.message ?? "").slice(0, 400) };
	res.headWhileFull = lastGen(A, W);
	unlinkSync(filler);
	await sleep(2000);
	res.freeMBAfterRelease = freeMB(small);
	try {
		writeFileSync(join(W, "after-release.txt"), "ok\n");
		res.worktreeUsable = readFileSync(join(W, "after-release.txt"), "utf8") === "ok\n";
	} catch (e) {
		res.worktreeUsable = `ERR ${e.code} ${e.message}`.slice(0, 200);
	}
	let s3 = A(["snapshots", "save", "--worktree", W, "--json"]);
	if ((s3.j?.error?.code ?? s3.j?.code) === "not-mounted") {
		// Follow the message: mount the worktree again from outside it, then save.
		const rr = A(["snapshots", "restore", "--chain", String(g.chain), "--into", W, "--json"]);
		res.remountByMessage = { rc: rr.rc, status: rr.j?.status, code: rr.j?.error?.code ?? rr.j?.code, message: String(rr.j?.error?.message ?? "").slice(0, 300) };
		s3 = A(["snapshots", "save", "--worktree", W, "--json"]);
	}
	res.saveAfterRelease = { rc: s3.rc, saved: s3.j?.saved, generation: s3.j?.generation, code: s3.j?.error?.code ?? s3.j?.code, message: String(s3.j?.error?.message ?? "").slice(0, 300) };
	res.headEnd = lastGen(A, W);
	res.restoreB = compareRestore(cell, W, g.chain, { storage: cfg.storage, ...cfg.settings, ...(cfg.settingsB ?? {}) });
	res.verdict = res.saveAfterRelease.rc === 0 && res.restoreB.treeEqual && (res.saveWhileFull.rc === 0 || res.headWhileFull.gen === g.gen) ? "PASS" : "FAIL";
	J(res);
	L(`${res.verdict} ${cell} ${cfg.label}: full write ${JSON.stringify(big)}; save while full ${JSON.stringify(res.saveWhileFull)}; head ${g.gen}->${res.headWhileFull.gen}->${res.headEnd.gen}; usable=${res.worktreeUsable}; restore ${JSON.stringify(res.restoreB).slice(0, 300)}`);
})();

if (cfg.cells.wtFull && (!only || only === "wtFull")) await (async () => {
	const cell = "wtFull";
	const snap = { storage: cfg.storage, ...cfg.settings, imageSizeBytes: cfg.cells.wtFull.imageSizeBytes ?? 2147483648 };
	const su2 = await setup(cell, snap);
	if (!su2) return J({ label: cfg.label, cell, verdict: "SETUP-FAILED" });
	const { A, W, g } = su2;
	const big = writeData(join(W, "fill.bin"), 64 * 1024 ** 3);
	const res = { label: cfg.label, cell, worktreeWrite: big, worktreeFreeMB: freeMB(W) };
	const s2 = A(["snapshots", "save", "--worktree", W, "--json"]);
	res.saveWhileFull = { rc: s2.rc, saved: s2.j?.saved, generation: s2.j?.generation, code: s2.j?.error?.code ?? s2.j?.code, message: String(s2.j?.error?.message ?? "").slice(0, 400) };
	res.head = lastGen(A, W);
	res.restoreB = compareRestore(cell, W, g.chain, { storage: cfg.storage, ...cfg.settings, ...(cfg.settingsB ?? {}) });
	res.verdict = res.saveWhileFull.rc === 0 && res.restoreB.treeEqual ? "PASS" : "FAIL";
	J(res);
	L(`${res.verdict} ${cell} ${cfg.label}: wrote ${big.written} (${big.error}); save ${JSON.stringify(res.saveWhileFull)}; restore ${JSON.stringify(res.restoreB).slice(0, 300)}`);
})();

if (cfg.cells.storeFull && (!only || only === "storeFull")) await (async () => {
	const cell = "storeFull";
	const storeDir = cfg.cells.storeFull.storeDir;
	rmSync(join(storeDir, "store"), { recursive: true, force: true });
	const storage = pathToFileURL(join(storeDir, "store")).href;
	const snap = { storage, ...cfg.settings };
	const su3 = await setup(cell, snap);
	if (!su3) return J({ label: cfg.label, cell, verdict: "SETUP-FAILED" });
	const { A, W, g } = su3;
	const res = { label: cfg.label, cell, storeFreeMB: freeMB(storeDir) };
	const big = writeData(join(W, "big.bin"), (Number(res.storeFreeMB) + 200) * 1048576);
	res.worktreeWrite = big;
	const s2 = A(["snapshots", "save", "--worktree", W, "--json"]);
	res.saveStoreFull = { rc: s2.rc, saved: s2.j?.saved, code: s2.j?.error?.code ?? s2.j?.code, message: String(s2.j?.error?.message ?? s2.j?.message ?? "").slice(0, 400) };
	res.headAfter = lastGen(A, W);
	res.storeFreeMBAfter = freeMB(storeDir);
	unlinkSync(join(W, "big.bin"));
	writeFileSync(join(W, "small.txt"), "small\n");
	const s3 = A(["snapshots", "save", "--worktree", W, "--json"]);
	res.saveAfterShrink = { rc: s3.rc, saved: s3.j?.saved, generation: s3.j?.generation, code: s3.j?.error?.code ?? s3.j?.code, message: String(s3.j?.error?.message ?? "").slice(0, 300) };
	res.headEnd = lastGen(A, W);
	res.restoreB = compareRestore(cell, W, g.chain, { storage, ...cfg.settings, ...(cfg.settingsB ?? {}) });
	res.verdict = res.saveAfterShrink.rc === 0 && res.restoreB.treeEqual && (res.saveStoreFull.rc === 0 || res.headAfter.gen === g.gen) ? "PASS" : "FAIL";
	J(res);
	L(`${res.verdict} ${cell} ${cfg.label}: save with store full ${JSON.stringify(res.saveStoreFull)}; head ${g.gen}->${res.headAfter.gen}->${res.headEnd.gen}; store free ${res.storeFreeMB}->${res.storeFreeMBAfter} MB; restore ${JSON.stringify(res.restoreB).slice(0, 300)}`);
})();
L(`FULL_DONE ${cfg.label}`);
process.exit(0);
