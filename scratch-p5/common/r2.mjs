// r2.mjs CONFIG.json : storage check R2 on every surface. Snapshots requested on with no / invalid / unreachable /
// unauthorized storage must write no snapshot data anywhere, show one plain message, and let every turn finish.
// CONFIG: { label, root, port, out, turns, surfaces[], goodStorage, goodSettings{}, goodEnv{}, baseRepo, baseRef,
//   variants:[{ id, cwd:"plain"|"wt", storage|null, cred?, block? }], block:{ on:[cmd,...args], off:[cmd,...args] },
//   storageCount?:[cmd,...args] (prints the number of objects under the good storage prefix) }
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDirOf, cellEnv, dbScan, firstJson, gitInit, log, mkdirSync, newCli, newFiles, runCli, sh, sleep, snapshotLines, startFakeAi, statSync, writeFakeModel, existsSync, readdirSync } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, ""));
const cli = newCli();
const root = cfg.root;
const OUT = cfg.out;
mkdirSync(root, { recursive: true });
const L = (s) => log(join(OUT, `r2-${cfg.label}.log`), s);
const J = (o) => log(join(OUT, `r2-${cfg.label}.jsonl`), JSON.stringify(o));
const port = cfg.port ?? 18999;
const stopAi = startFakeAi(here, port, join(OUT, `fakeai-r2-${cfg.label}.log`));
await sleep(1000);
const turns = cfg.turns ?? 2;
const onlyVariants = process.env.P5_VARIANTS ? process.env.P5_VARIANTS.split(",") : undefined;
const onlySurfaces = process.env.P5_SURFACES ? process.env.P5_SURFACES.split(",") : undefined;

function storageCount() {
	if (!cfg.storageCount) return undefined;
	const [c, ...a] = cfg.storageCount;
	const r = sh(c, a);
	const n = Number.parseInt(r.out.trim().split(/\s+/).pop(), 10);
	return Number.isFinite(n) ? n : `ERR ${r.err.slice(0, 200)}`;
}
function block(on) {
	const cmd = on ? cfg.block?.on : cfg.block?.off;
	if (!cmd) return;
	const [c, ...a] = cmd;
	const r = sh(c, a);
	L(`  block ${on ? "on" : "off"} rc=${r.rc} ${r.err.trim().slice(0, 200)}`);
}

// ---- worktree used by the "wt" variants (prepared with the good storage) ----
const prepHome = join(root, "prep");
const W = join(root, "wt");
let wtReady = false;
const wanted = cfg.variants.filter((v) => !onlyVariants || onlyVariants.includes(v.id));
if (wanted.some((v) => v.cwd === "wt")) {
	const env = cellEnv(prepHome, cfg.goodEnv);
	const ag = agentDirOf(prepHome);
	writeFakeModel(ag, port, { snapshots: { on: true, storage: cfg.goodStorage, ...cfg.goodSettings } });
	if (cfg.prepCommands) for (const c of cfg.prepCommands) { const r = runCli(cli, c, { cwd: prepHome, env }); L(`prep ${c.join(" ")} rc=${r.rc} ${(r.out + r.err).trim().slice(0, 300)}`); }
	const bc = runCli(cli, ["snapshots", "base", "create", "--repo", cfg.baseRepo, "--ref", cfg.baseRef ?? "main", "--json"], { cwd: prepHome, env, timeoutMs: 900000 });
	const base = firstJson(bc.out);
	const baseId = base?.base?.baseId ?? base?.baseId;
	L(`prep base create rc=${bc.rc} ms=${bc.ms} baseId=${baseId} ${bc.rc ? (bc.out + bc.err).slice(0, 600) : ""}`);
	const ini = runCli(cli, ["snapshots", "init", "--base", String(baseId), "--worktree", W, "--json"], { cwd: prepHome, env, timeoutMs: 900000 });
	L(`prep init rc=${ini.rc} ms=${ini.ms} ${(ini.out + ini.err).replace(/\s+/g, " ").slice(0, 400)}`);
	const sv = runCli(cli, ["snapshots", "save", "--worktree", W, "--json"], { cwd: prepHome, env, timeoutMs: 900000 });
	L(`prep save rc=${sv.rc} ms=${sv.ms} ${(sv.out + sv.err).replace(/\s+/g, " ").slice(0, 400)}`);
	wtReady = ini.rc === 0 && existsSync(join(W, ".git"));
	L(`prep worktree ready=${wtReady} entries=${existsSync(W) ? readdirSync(W).length : "absent"}`);
}

function rpcSession({ cwd, env, args, setSnapshots, nPrompts }) {
	return new Promise((resolve) => {
		const p = spawn(process.execPath, [cli, ...args, "--mode", "rpc"], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		const lines = [];
		let err = "";
		let buf = "";
		const waiters = [];
		p.stdout.on("data", (d) => {
			buf += d;
			let i;
			while ((i = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, i).trim();
				buf = buf.slice(i + 1);
				if (!line) continue;
				let o;
				try {
					o = JSON.parse(line);
				} catch {
					o = { raw: line };
				}
				lines.push(o);
				for (const w of [...waiters]) if (w.test(o)) {
					waiters.splice(waiters.indexOf(w), 1);
					w.done(o);
				}
			}
		});
		p.stderr.on("data", (d) => (err += d));
		const waitFor = (test, toMs) =>
			new Promise((res) => {
				const w = { test, done: res };
				waiters.push(w);
				setTimeout(() => {
					const k = waiters.indexOf(w);
					if (k >= 0) {
						waiters.splice(k, 1);
						res(undefined);
					}
				}, toMs);
			});
		const send = (o) => p.stdin.write(`${JSON.stringify(o)}\n`);
		(async () => {
			const res = { responses: {}, agentEnds: 0 };
			send({ id: "s0", type: "get_state" });
			res.responses.s0 = await waitFor((o) => o.id === "s0", 30000);
			if (setSnapshots) {
				send({ id: "set", type: "set_snapshots", ...setSnapshots });
				res.responses.set = await waitFor((o) => o.id === "set", 60000);
				send({ id: "s1", type: "get_state" });
				res.responses.s1 = await waitFor((o) => o.id === "s1", 30000);
			}
			for (let k = 0; k < nPrompts; k++) {
				const end = waitFor((o) => o.type === "agent_end", 180000);
				send({ id: `p${k}`, type: "prompt", message: `turn ${k}: write a file` });
				if (await end) res.agentEnds++;
				await sleep(2500);
			}
			await sleep(6000);
			send({ id: "s2", type: "get_state" });
			res.responses.s2 = await waitFor((o) => o.id === "s2", 30000);
			p.stdin.end();
			const exited = await new Promise((r) => {
				const t = setTimeout(() => {
					p.kill();
					r("killed");
				}, 30000);
				p.on("exit", (c) => {
					clearTimeout(t);
					r(c);
				});
			});
			resolve({ ...res, exit: exited, lines, err });
		})();
	});
}

function tmpNew(since) {
	const d = tmpdir();
	const hits = [];
	for (const n of readdirSync(d)) {
		if (!/atomic|snapshot|bdiff|blockdiff/i.test(n)) continue;
		try {
			const st = statSync(join(d, n));
			if (st.mtimeMs >= since || st.birthtimeMs >= since) hits.push(join(d, n));
		} catch {}
	}
	return hits;
}

function brief(o) {
	return JSON.stringify(o)?.slice(0, 900);
}

for (const v of wanted) {
	for (const s of cfg.surfaces) {
		if (onlySurfaces && !onlySurfaces.includes(s)) continue;
		const id = `${v.id}/${s}`;
		if (v.cwd === "wt" && !wtReady) {
			J({ cell: id, verdict: "SKIP", why: "worktree not prepared" });
			continue;
		}
		const home = v.cwd === "wt" ? prepHome : join(root, "cells", `${v.id}-${s}`);
		if (v.cwd !== "wt") rmSync(home, { recursive: true, force: true });
		const cwd = v.cwd === "wt" ? W : join(home, "repo");
		if (v.cwd !== "wt") gitInit(cwd);
		const ag = agentDirOf(home);
		const keep = v.cwd === "wt" ? { ...cfg.goodSettings } : {};
		const snapSettings = s === "settings" ? { on: true, ...(v.storage ? { storage: v.storage } : {}), ...keep } : Object.keys(keep).length ? keep : undefined;
		writeFakeModel(ag, port, snapSettings ? { snapshots: snapSettings } : {});
		const extraEnv = { ...(v.cwd === "wt" ? cfg.goodEnv : {}) };
		if (s === "env" || s === "env-rpc") {
			extraEnv.ATOMIC_SNAPSHOTS = "1";
			if (v.storage) extraEnv.ATOMIC_SNAPSHOTS_STORAGE = v.storage;
		}
		if (v.cred && (s === "env" || s === "env-rpc" || s === "settings")) extraEnv.ATOMIC_SNAPSHOTS_CREDENTIAL_FILE = v.cred;
		const env = cellEnv(home, extraEnv);
		const flagArgs = s === "cli" ? ["--snapshots", ...(v.storage ? ["--snapshots-storage", v.storage] : []), ...(v.cred ? ["--snapshots-credential-file", v.cred] : [])] : [];
		const before = { db: await dbScan(home), objects: v.cwd === "wt" || v.storage === cfg.goodStorage ? storageCount() : undefined };
		await sleep(1100);
		const t0 = Date.now();
		await sleep(1100);
		if (v.block) block(true);
		const rec = { cell: id, label: cfg.label, cwdKind: v.cwd, storage: v.storage, cred: v.cred ? "file" : undefined };
		const sessions = [];
		try {
			if (s === "cli" || s === "env" || s === "settings") {
				const st = runCli(cli, ["snapshots", "status", ...flagArgs], { cwd, env, timeoutMs: 120000 });
				rec.status = { rc: st.rc, text: (st.out + st.err).trim().slice(0, 700) };
				const stj = runCli(cli, ["snapshots", "status", "--json", ...flagArgs], { cwd, env, timeoutMs: 120000 });
				const sj = firstJson(stj.out) ?? {};
				rec.statusJson = { rc: stj.rc, on: sj.on, enabled: sj.enabled, active: sj.active, requested: sj.requested, source: sj.source, configError: sj.configError };
				for (let k = 0; k < turns; k++) {
					const r = runCli(cli, [...flagArgs, ...(k ? ["--continue"] : []), "-p", `turn ${k}: write a file`], { cwd, env, timeoutMs: 300000 });
					sessions.push({ rc: r.rc, ms: r.ms, snapshotLines: snapshotLines(r.out + "\n" + r.err), tail: (r.out + r.err).trim().slice(-300) });
				}
				const sv = runCli(cli, ["snapshots", "save", "--json", ...flagArgs.filter((a) => a !== "--snapshots")], { cwd, env, timeoutMs: 300000 });
				const svj = firstJson(sv.out + sv.err) ?? {};
				rec.manualSave = { rc: sv.rc, saved: svj.saved, code: svj.error?.code ?? svj.code, message: (svj.error?.message ?? svj.message ?? (sv.out + sv.err)).toString().replace(/\s+/g, " ").slice(0, 400) };
			} else if (s === "sdk") {
				const snap = { on: true, ...(v.storage ? { storage: v.storage } : {}), ...(v.cred ? { credentialFile: v.cred } : {}), ...(v.cwd === "wt" ? cfg.goodSettings : {}) };
				const r = sh(process.execPath, [join(here, "sdk-cell.mjs"), cwd, JSON.stringify(snap), String(turns + 1)], { cwd, env, timeout: 600000 });
				const line = (r.out.split("\n").find((x) => x.startsWith("SDKRESULT ")) ?? "").slice(10);
				let res;
				try {
					res = JSON.parse(line);
				} catch {
					res = { unparsed: (r.out + r.err).slice(-800) };
				}
				const notices = [...(res.events ?? []).filter((e) => e.notice).map((e) => e.notice), ...(res.snapshotRestore?.notice ? [res.snapshotRestore.notice] : res.snapshotRestore?.message && res.snapshotRestore?.status !== "restored" && res.snapshotRestore?.status !== "current" ? [`restore.message: ${res.snapshotRestore.message}`] : [])];
				sessions.push({ rc: r.rc, turns: res.turns, createThrew: res.createThrew, notices, warnings: res.warnings, stderrSnapshotLines: snapshotLines(r.err), events: res.events, status: res.status, restore: res.snapshotRestore && brief(res.snapshotRestore) });
			} else if (s === "rpc" || s === "env-rpc") {
				const set = s === "rpc" ? { on: true, ...(v.storage ? { storage: v.storage } : {}), ...(v.credInline ? { credential: v.credInline } : {}) } : undefined;
				const r = await rpcSession({ cwd, env, args: [], setSnapshots: set, nPrompts: turns + 1 });
				const snapLines = r.lines.filter((o) => /^snapshot_/.test(o.type ?? "") && (o.notice || o.report?.error || (o.report?.why && o.report.why !== "snapshots-off")));
				if (r.responses.set && r.responses.set.success === false) snapLines.unshift({ type: "set_snapshots refused", error: r.responses.set.error });
				const setData = r.responses.set?.data?.snapshots ?? r.responses.set?.data;
				if (r.responses.set?.success && setData && (setData.check?.ok === false || setData.checkError || setData.configError || setData.active === false)) snapLines.unshift({ type: "set_snapshots warned", check: setData.check, checkError: setData.checkError, configError: setData.configError, active: setData.active });
				const st = (o) => o?.data?.snapshots ?? o?.data?.state?.snapshots;
				sessions.push({ exit: r.exit, agentEnds: r.agentEnds, set: r.responses.set && { success: r.responses.set.success, error: r.responses.set.error, data: JSON.stringify(r.responses.set.data ?? null).slice(0, 1500) }, stateAfterSet: brief(st(r.responses.s1)), stateEnd: brief(st(r.responses.s2)), snapshotEvents: snapLines.map((o) => brief(o)), stderrSnapshotLines: snapshotLines(r.err) });
			}
		} finally {
			if (v.block) block(false);
		}
		await sleep(1500);
		const written = readdirSync(cwd).filter((n) => n.startsWith("p5-")).length;
		const cwdJunk = v.cwd === "plain" ? newFiles([cwd], t0, /\/\.git(\/|$)|\/p5-[^/]*$/) : [];
		const skipAgent = /\/(sessions|open-sessions|session-claims|npm|workflows|logs|extensions|trust[^/]*|settings\.json|models\.json|auth\.json|\.atomic-storage-home|[^/]*\.log)(\/|$)/;
		const leftovers = [
			...newFiles([ag], t0, skipAgent),
			...tmpNew(t0),
			...(cfg.goodSettings?.imageDir ? newFiles([cfg.goodSettings.imageDir], t0, /\.(img|vhdx|sparseimage|dmg)$/) : []),
			...(cfg.goodSettings?.baseCacheDir ? newFiles([cfg.goodSettings.baseCacheDir], t0) : []),
			...cwdJunk,
		];
		const after = { db: await dbScan(home), objects: before.objects !== undefined ? storageCount() : undefined };
		const pointers = (d) => Object.values(d).reduce((a, x) => a + (x.pointers ?? 0), 0);
		rec.surface = s;
		rec.sessions = sessions;
		rec.turnFilesWritten = written;
		rec.leftovers = leftovers.slice(0, 30);
		rec.dbPointersDelta = pointers(after.db) - pointers(before.db);
		rec.objectsBefore = before.objects;
		rec.objectsAfter = after.objects;
		const msgCounts = sessions.map((x) => (x.snapshotLines ?? x.notices ?? x.snapshotEvents ?? []).length + (x.stderrSnapshotLines?.length ?? 0));
		const turnsOk = s === "sdk" ? (sessions[0]?.turns ?? []).every((t) => t.ok) && (sessions[0]?.turns ?? []).length > 0 : s.endsWith("rpc") ? sessions[0]?.agentEnds === turns + 1 : sessions.every((x) => x.rc === 0);
		rec.msgCounts = msgCounts;
		rec.turnsOk = turnsOk;
		const clean = leftovers.length === 0 && rec.dbPointersDelta === 0 && (before.objects === undefined || before.objects === after.objects);
		rec.verdict = turnsOk && clean && msgCounts.every((n) => n >= 1) ? (msgCounts.every((n) => n === 1) ? "PASS" : "REVIEW-msgcount") : "FAIL";
		J(rec);
		L(`${rec.verdict} ${id} turnsOk=${turnsOk} msgs=${msgCounts.join(",")} leftovers=${leftovers.length} dbPtrΔ=${rec.dbPointersDelta} objects=${before.objects}->${after.objects}`);
	}
}
stopAi();
L(`R2_DONE ${cfg.label}`);
process.exit(0);
