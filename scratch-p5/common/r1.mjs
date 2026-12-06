// r1.mjs CONFIG.json : upgrade check R1. A real 0.10.31 CLI writes a store (sessions with worktree_snapshot entries) under
// old settings; then the new build: snapshots off, the old key ignored with one notice, nothing written, resumed sessions
// intact, legacy entries tombstoned only after the first prompt, 0.10.31 still opens the tombstoned session, and
// `snapshots on|off` write snapshots.on and drop snapshots.enabled.
// CONFIG: { label, root, out, port, oldCli, variants?: ["old-block","enabled-only","none"] }
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { agentDirOf, cellEnv, dbScan, firstJson, gitInit, log, newCli, newFiles, readJson, runCli, sleep, snapshotLines, startFakeAi, writeFakeModel } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, ""));
const cli = newCli();
const old = cfg.oldCli;
const port = cfg.port ?? 18998;
const L = (s) => log(join(cfg.out, `r1-${cfg.label}.log`), s);
const J = (o) => log(join(cfg.out, `r1-${cfg.label}.jsonl`), JSON.stringify(o));
const stopAi = startFakeAi(here, port, join(cfg.out, `fakeai-r1-${cfg.label}.log`));
await sleep(1000);
const sum = (d, k) => Object.values(d).reduce((a, x) => a + (x[k] ?? 0), 0);
const OLD_SETTINGS = {
	"old-block": { snapshots: { enabled: true, fullEvery: 10, autoCollect: true, collectIntervalSeconds: 3600, graceSeconds: 3600, includeUntracked: true, maxFileBytes: 5242880, maxSnapshotBytes: 52428800 }, resume: { setupCommand: "echo hi" } },
	"enabled-only": { snapshots: { enabled: true } },
	none: {},
};

function openOnlyRpc(cwd, env) {
	// Opens the newest session (--continue) in RPC mode, asks for state, exits: startup only, no prompt.
	return new Promise((resolve) => {
		const p = spawn(process.execPath, [cli, "--continue", "--mode", "rpc"], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		let out = "";
		let err = "";
		p.stdout.on("data", (d) => (out += d));
		p.stderr.on("data", (d) => (err += d));
		p.stdin.write(`${JSON.stringify({ id: "s", type: "get_state" })}\n`);
		setTimeout(() => p.stdin.end(), 8000);
		const t = setTimeout(() => p.kill(), 40000);
		p.on("exit", (c) => {
			clearTimeout(t);
			resolve({ rc: c, snapshotLines: snapshotLines(out.split("\n").filter((l) => !l.includes('"id":"s"')).join("\n") + err) });
		});
	});
}

for (const v of cfg.variants ?? Object.keys(OLD_SETTINGS)) {
	const home = join(cfg.root, `r1-${v}`);
	rmSync(home, { recursive: true, force: true });
	const repo = join(home, "repo");
	gitInit(repo);
	const ag = agentDirOf(home);
	writeFakeModel(ag, port, OLD_SETTINGS[v]);
	const env = cellEnv(home);
	const rec = { cell: `R1/${v}`, label: cfg.label };
	// 0.10.31 writes the store.
	rec.oldVersion = runCli(old, ["--version"], { cwd: repo, env }).out.trim();
	rec.oldTurns = [];
	for (let k = 0; k < 2; k++) {
		const r = runCli(old, [...(k ? ["--continue"] : []), "-p", `old turn ${k}: write a file`], { cwd: repo, env, timeoutMs: 300000 });
		rec.oldTurns.push({ rc: r.rc, ms: r.ms, tail: (r.out + r.err).trim().slice(-200) });
	}
	await sleep(1500);
	const db0 = await dbScan(home);
	rec.storeAfterOld = { legacy: sum(db0, "legacy"), tombstones: sum(db0, "tombstones"), sessions: sum(db0, "sessions"), dbs: Object.keys(db0) };
	const t0 = Date.now() - 1500;
	await sleep(1600);
	// New build: status.
	const st = runCli(cli, ["snapshots", "status"], { cwd: repo, env });
	rec.status = { rc: st.rc, text: (st.out + st.err).trim().slice(0, 900) };
	const sj = firstJson(runCli(cli, ["snapshots", "status", "--json"], { cwd: repo, env }).out) ?? {};
	rec.statusJson = { on: sj.on, enabled: sj.enabled, active: sj.active, requested: sj.requested, source: sj.source, removedSettings: sj.removedSettings?.map((x) => x.key) };
	// Startup without a prompt must not tombstone.
	const open = await openOnlyRpc(repo, env);
	await sleep(3000);
	const db1 = await dbScan(home);
	rec.afterOpenNoPrompt = { rc: open.rc, snapshotLines: open.snapshotLines, legacy: sum(db1, "legacy"), tombstones: sum(db1, "tombstones") };
	// First prompt on the resumed 0.10.31 session.
	const newTurns = [];
	for (let k = 0; k < 2; k++) {
		const r = runCli(cli, ["--continue", "-p", `new turn ${k}: write a file`], { cwd: repo, env, timeoutMs: 300000 });
		newTurns.push({ rc: r.rc, ms: r.ms, snapshotLines: snapshotLines(r.out + "\n" + r.err), tail: (r.out + r.err).trim().slice(-200) });
		if (k === 0) {
			let db2;
			for (let w = 0; w < 10; w++) {
				db2 = await dbScan(home);
				if (sum(db2, "legacy") === 0 || sum(db2, "tombstones") > 0) break;
				await sleep(2000);
			}
			rec.afterFirstPrompt = { legacy: sum(db2, "legacy"), tombstones: sum(db2, "tombstones") };
		}
	}
	rec.newTurns = newTurns;
	const skipAgent = /\/(sessions|open-sessions|session-claims|npm|workflows|logs|extensions|trust[^/]*|settings\.json|models\.json|auth\.json|\.atomic-storage-home|[^/]*\.log)(\/|$)/;
	rec.leftovers = newFiles([ag], t0, skipAgent).filter((p) => !/worktree-snapshots\/capture-index/.test(p.replaceAll("\\", "/"))).slice(0, 30);
	rec.leftoversAll = newFiles([ag], t0, skipAgent).length;
	// 0.10.31 reopens the session after tombstoning.
	const ro = runCli(old, ["--continue", "-p", "old turn after upgrade: write a file"], { cwd: repo, env, timeoutMs: 300000 });
	rec.oldAfter = { rc: ro.rc, tail: (ro.out + ro.err).trim().slice(-300) };
	const db3 = await dbScan(home);
	rec.storeEnd = { legacy: sum(db3, "legacy"), tombstones: sum(db3, "tombstones"), pointers: sum(db3, "pointers"), sessions: sum(db3, "sessions") };
	// on / off migrate the key.
	const on = runCli(cli, ["snapshots", "on", "--storage", pathToFileURL(join(home, "store")).href], { cwd: repo, env });
	const sOn = readJson(join(ag, "settings.json"))?.snapshots ?? {};
	const stOn = runCli(cli, ["snapshots", "status"], { cwd: repo, env });
	const off = runCli(cli, ["snapshots", "off"], { cwd: repo, env });
	const sOff = readJson(join(ag, "settings.json"))?.snapshots ?? {};
	rec.onOff = { onRc: on.rc, onText: (on.out + on.err).trim().slice(0, 300), afterOn: sOn, statusAfterOn: (stOn.out + stOn.err).trim().split("\n")[0], offRc: off.rc, afterOff: sOff };
	const fails = [];
	const enabledVariant = v !== "none";
	if (rec.oldTurns.some((t) => t.rc !== 0)) fails.push("0.10.31 turns failed (fixture)");
	if (enabledVariant && rec.storeAfterOld.legacy === 0) fails.push("fixture has no worktree_snapshot entries");
	if (rec.statusJson.active) fails.push("active after upgrade");
	if (rec.statusJson.on === true || rec.statusJson.enabled === true) fails.push("requested on after upgrade");
	if (enabledVariant && !/snapshots\.enabled/.test(rec.status.text)) fails.push("status does not name the ignored key");
	if (rec.afterOpenNoPrompt.tombstones > rec.storeAfterOld.tombstones) fails.push("tombstoned at startup before a prompt");
	if (newTurns.some((t) => t.rc !== 0)) fails.push("new build turn failed");
	if (newTurns.some((t) => t.snapshotLines.length > 2)) fails.push("more than one snapshot notice in a session");
	if (enabledVariant && rec.storeAfterOld.legacy > 0 && rec.afterFirstPrompt.tombstones === 0) fails.push("no tombstones after first prompt");
	if (rec.leftovers.length) fails.push("snapshot data written after upgrade");
	if (rec.storeEnd.pointers > 0) fails.push("new snapshot pointer entries written");
	if (rec.oldAfter.rc !== 0) fails.push("0.10.31 cannot reopen the tombstoned session");
	if (sOn.on !== true || "enabled" in sOn) fails.push("snapshots on did not write snapshots.on / drop enabled");
	if (sOff.on !== false || "enabled" in sOff) fails.push("snapshots off did not write snapshots.on:false / drop enabled");
	rec.fails = fails;
	rec.verdict = fails.length ? "FAIL" : "PASS";
	J(rec);
	L(`${rec.verdict} R1/${v} ${fails.join("; ")} | legacy ${rec.storeAfterOld.legacy} -> open ${rec.afterOpenNoPrompt.tombstones}t -> prompt ${rec.afterFirstPrompt?.tombstones}t/${rec.afterFirstPrompt?.legacy}l | status: ${rec.status.text.split("\n")[0]}`);
}
stopAi();
L(`R1_DONE ${cfg.label}`);
process.exit(0);
