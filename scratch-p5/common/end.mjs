// end.mjs CONFIG.json : Linux session-end save, busy end, detach-remount per filesystem (ext4, XFS r0, XFS r1, btrfs).
// Every step must leave the worktree mounted with the new files in the image (checked by a final restore elsewhere).
// CONFIG: { label, root, out, port, storage, settings{imageDir,baseCacheDir}, env{}, prepCommands[[...]], repo, ref, bigGiB }
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDirOf, cellEnv, diffDigests, digestTree, firstJson, log, mkdirSync, newCli, readdirSync, runCli, sh, sleep, snapshotLines, startFakeAi, writeFakeModel } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, ""));
const cli = newCli();
const port = cfg.port ?? 18997;
const L = (s) => log(join(cfg.out, `end-${cfg.label}.log`), s);
const J = (o) => log(join(cfg.out, `end-${cfg.label}.jsonl`), JSON.stringify(o));
const stopAi = startFakeAi(here, port, join(cfg.out, `fakeai-end-${cfg.label}.log`));
await sleep(800);
mkdirSync(cfg.root, { recursive: true });
const homeA = join(cfg.root, "home-A");
rmSync(homeA, { recursive: true, force: true });
writeFakeModel(agentDirOf(homeA), port, { snapshots: { on: true, storage: cfg.storage, ...cfg.settings } });
const envA = cellEnv(homeA, cfg.env ?? {});
const W = join(cfg.root, "wt");
const A = (args, cwd = cfg.root, t = 1800000) => {
	const r = runCli(cli, args, { cwd, env: envA, timeoutMs: t });
	return { ...r, j: firstJson(r.out) ?? firstJson(r.err) };
};
for (const c of cfg.prepCommands ?? []) A(c, cfg.root, 600000);
const mountOf = () =>
	process.platform === "darwin"
		? (sh("mount", []).out.split("\n").find((l) => l.includes(` on ${W} (`) || l.includes(` on /private${W} (`)) ?? "").trim()
		: sh("findmnt", ["-no", "SOURCE,FSTYPE", "--mountpoint", W]).out.trim();
const gen = () => {
	const s = A(["snapshots", "status", "--worktree", W, "--json"]);
	return { gen: s.j?.last?.generation ?? null, saved: s.j?.saved ?? s.j?.head?.saved, chain: s.j?.chain };
};
const results = [];
async function step(name, fn) {
	const g0 = gen();
	const t0 = Date.now();
	let r;
	try {
		r = await fn();
	} catch (e) {
		r = { threw: String(e).slice(0, 300) };
	}
	const g1 = gen();
	const probe = `probe-${name}.txt`;
	let probeOk;
	if (!mountOf()) probeOk = "skipped: not mounted";
	else try {
		writeFileSync(join(W, probe), `${name}\n`);
		probeOk = readFileSync(join(W, probe), "utf8") === `${name}\n`;
	} catch (e) {
		probeOk = `ERR ${e.code}`;
	}
	const rec = { label: cfg.label, step: name, ms: Date.now() - t0, genBefore: g0.gen, genAfter: g1.gen, savedAfter: g1.saved, mount: mountOf(), probeWritable: probeOk, ...r };
	results.push(rec);
	J(rec);
	L(`${name}: gen ${g0.gen}->${g1.gen} saved=${g1.saved} mount="${rec.mount}" ms=${rec.ms} ${JSON.stringify(r).slice(0, 400)}`);
	return rec;
}

const b = A(["snapshots", "base", "create", "--repo", cfg.repo, "--ref", cfg.ref ?? "main", "--json"]);
const baseId = b.j?.base?.baseId ?? b.j?.baseId;
const ini = A(["snapshots", "init", "--base", String(baseId), "--worktree", W, "--json"]);
L(`init rc=${ini.rc} base=${baseId} mount="${mountOf()}"`);
const first = A(["snapshots", "save", "--worktree", W, "--json"]);
L(`first save rc=${first.rc} saved=${first.j?.saved} gen=${first.j?.generation} mount="${mountOf()}"`);

await step("print-end", async () => {
	const r = runCli(cli, ["-p", "write a file"], { cwd: W, env: envA, timeoutMs: 600000 });
	return { rc: r.rc, snapshotLines: snapshotLines(r.out + "\n" + r.err) };
});

await step("print-end-shell", async () => {
	const r = sh("sh", ["-c", `cd "${W}" && "${process.execPath}" "${cli}" -p "write a file"; echo "SHELL_STILL_HERE rc=$?"`], { cwd: cfg.root, env: envA, timeout: 600000 });
	return { out: (r.out.match(/SHELL_STILL_HERE rc=\d+/) || [""])[0], snapshotLines: snapshotLines(r.out + "\n" + r.err) };
});

await step("rpc-end", async () => {
	const p = spawn(process.execPath, [cli, "--mode", "rpc"], { cwd: W, env: envA, stdio: ["pipe", "pipe", "pipe"] });
	let out = "";
	let err = "";
	p.stdout.on("data", (d) => (out += d));
	p.stderr.on("data", (d) => (err += d));
	p.stdin.write(`${JSON.stringify({ id: "p", type: "prompt", message: "write a file" })}\n`);
	for (let i = 0; i < 120 && !out.includes('"agent_end"'); i++) await sleep(500);
	await sleep(1500);
	p.stdin.end();
	const code = await new Promise((r) => {
		const t = setTimeout(() => {
			p.kill();
			r("killed after 180 s");
		}, 180000);
		p.on("exit", (c) => {
			clearTimeout(t);
			r(c);
		});
	});
	return { exit: code, snapshotEvents: out.split("\n").filter((l) => /"type":"snapshot_/.test(l)).map((l) => l.slice(0, 300)), stderr: snapshotLines(err) };
});

await step("sdk-close-save", async () => {
	const r = sh(process.execPath, [join(here, "sdk-cell.mjs"), W, "-", "1"], { cwd: W, env: { ...envA, P5_CLOSE_SAVE: "1" }, timeout: 600000 });
	const line = (r.out.split("\n").find((x) => x.startsWith("SDKRESULT ")) ?? "").slice(10);
	try {
		const j = JSON.parse(line);
		return { turns: j.turns, close: j.close, events: j.events?.map((e) => `${e.type}:${e.saved ?? ""}:${e.code ?? ""}`) };
	} catch {
		return { unparsed: (r.out + r.err).slice(-400) };
	}
});

await step("remount-after-release", async () => {
	const c = gen().chain;
	const r = A(["snapshots", "restore", "--chain", String(c), "--into", W, "--json"]);
	return { rc: r.rc, status: r.j?.status, code: r.j?.error?.code ?? r.j?.code, message: String(r.j?.error?.message ?? r.j?.message ?? "").replace(/\s+/g, " ").slice(0, 300) };
});

await step("cli-save-outside", async () => {
	writeFileSync(join(W, "x-outside.txt"), "outside\n");
	const r = A(["snapshots", "save", "--worktree", W, "--json"]);
	return { rc: r.rc, saved: r.j?.saved, unchanged: r.j?.unchanged, code: r.j?.error?.code ?? r.j?.code, message: String(r.j?.error?.message ?? r.j?.message ?? "").slice(0, 300), entriesVisible: readdirSync(W).length };
});

await step("cli-save-inside", async () => {
	writeFileSync(join(W, "x-inside.txt"), "inside\n");
	const r = A(["snapshots", "save", "--json"], W);
	return { rc: r.rc, saved: r.j?.saved, code: r.j?.error?.code ?? r.j?.code, message: String(r.j?.error?.message ?? r.j?.message ?? (r.out + r.err)).replace(/\s+/g, " ").slice(0, 400) };
});

await step("busy-small", async () => {
	writeFileSync(join(W, "x-busy-small.txt"), "busy small\n");
	const holder = spawn("sleep", ["600"], { cwd: W, stdio: "ignore", detached: true });
	await sleep(500);
	const r = A(["snapshots", "save", "--worktree", W, "--json"]);
	holder.kill();
	return { rc: r.rc, saved: r.j?.saved, code: r.j?.error?.code ?? r.j?.code, message: String(r.j?.error?.message ?? r.j?.message ?? "").replace(/\s+/g, " ").slice(0, 500), ms: r.ms };
});

await step("busy-big", async () => {
	const fd = openSync(join(W, "big-busy.bin"), "w");
	for (let i = 0; i < (cfg.bigGiB ?? 4) * 128; i++) writeSync(fd, randomBytes(8 * 1024 * 1024));
	closeSync(fd);
	spawnSync("sync");
	const holder = spawn("sleep", ["600"], { cwd: W, stdio: "ignore", detached: true });
	await sleep(500);
	const r = A(["snapshots", "save", "--worktree", W, "--json"]);
	holder.kill();
	return { rc: r.rc, saved: r.j?.saved, code: r.j?.error?.code ?? r.j?.code, message: String(r.j?.error?.message ?? r.j?.message ?? "").replace(/\s+/g, " ").slice(0, 500), ms: r.ms };
});

if (sh("tmux", ["-V"]).rc === 0) await step("tui-quit", async () => {
	const sess = `p5tui${process.pid}`;
	const envStr = Object.entries({ HOME: homeA, NO_COLOR: "1", ...(cfg.env ?? {}) }).map(([k, v]) => `${k}=${v}`).join(" ");
	const log0 = readFileSync(join(cfg.out, `fakeai-end-${cfg.label}.log`), "utf8").split("\n").length;
	sh("tmux", ["new-session", "-d", "-x", "200", "-y", "50", "-s", sess, "-c", W, `env ${envStr} ${process.execPath} ${cli}; echo TUI_EXIT=$?; sleep 600`]);
	await sleep(10000);
	sh("tmux", ["send-keys", "-t", sess, "-l", "write a file"]);
	sh("tmux", ["send-keys", "-t", sess, "Enter"]);
	for (let i = 0; i < 60; i++) {
		await sleep(1000);
		if (readFileSync(join(cfg.out, `fakeai-end-${cfg.label}.log`), "utf8").split("\n").length >= log0 + 2) break;
	}
	await sleep(4000);
	sh("tmux", ["send-keys", "-t", sess, "-l", "/quit"]);
	sh("tmux", ["send-keys", "-t", sess, "Enter"]);
	let screen = "";
	for (let i = 0; i < 120; i++) {
		await sleep(1000);
		screen = sh("tmux", ["capture-pane", "-p", "-t", sess, "-S", "-200"]).out;
		if (/TUI_EXIT=/.test(screen)) break;
	}
	sh("tmux", ["kill-session", "-t", sess]);
	return { exited: (screen.match(/TUI_EXIT=\d+/) || ["not exited"])[0], snapshotLines: snapshotLines(screen).slice(-5) };
});

// Final: drop the 4 GiB busy file, save, restore on a fresh machine dir, compare the whole tree.
try {
	rmSync(join(W, "big-busy.bin"), { force: true });
} catch {}
const fin = A(["snapshots", "save", "--worktree", W, "--json"]);
const homeB = join(cfg.root, "home-B");
rmSync(homeB, { recursive: true, force: true });
writeFakeModel(agentDirOf(homeB), port, { snapshots: { on: true, storage: cfg.storage, ...cfg.settings, imageDir: `${cfg.settings.imageDir}-B`, baseCacheDir: `${cfg.settings.baseCacheDir}-B` } });
const envB = cellEnv(homeB, cfg.env ?? {});
for (const c of cfg.prepCommands ?? []) runCli(cli, c, { cwd: cfg.root, env: envB, timeoutMs: 600000 });
const W2 = join(cfg.root, "wt-B");
const chain = gen().chain;
const rr = runCli(cli, ["snapshots", "restore", "--chain", String(chain), "--into", W2, "--json"], { cwd: cfg.root, env: envB, timeoutMs: 1800000 });
const da = digestTree(W);
let cmp;
try {
	const db = digestTree(W2);
	cmp = { treeEqual: da.sha256 === db.sha256, entries: `${da.count}/${db.count}`, diff: da.sha256 === db.sha256 ? undefined : diffDigests(da, db, 15) };
} catch (e) {
	cmp = { error: String(e).slice(0, 200) };
}
const probes = readdirSync(W).filter((n) => n.startsWith("probe-") || n.startsWith("p5-") || n.startsWith("x-"));
const final = { label: cfg.label, step: "final", finalSave: { rc: fin.rc, saved: fin.j?.saved, gen: fin.j?.generation }, restoreRc: rr.rc, ...cmp, probesInWorktree: probes.length };
J(final);
const bad = results.filter((r) => r.step !== "sdk-close-save" && (!r.mount || r.probeWritable !== true));
L(`${cmp.treeEqual && bad.length === 0 ? "PASS" : "FAIL"} end ${cfg.label}: restore-elsewhere tree ${cmp.treeEqual ? "equal" : "DIFFERENT"} (${cmp.entries}); steps not mounted/writable after: ${bad.map((r) => r.step).join(",") || "none"}; gens ${results.map((r) => `${r.step}:${r.genBefore}->${r.genAfter}`).join(" ")}`);
stopAi();
process.exit(0);
