// t7187.mjs ROOT OUT VARIANT=CLI_PATH... : timing of save-after-edit, idle save and restore --into in a worktree with
// ~100k files, per Atomic build. Each CLI_PATH is a dist/cli.js of a locally installed @bastani/atomic.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const [root, out, ...variants] = process.argv.slice(2);
const IS_WIN = process.platform === "win32";
const results = { platform: `${process.platform}-${process.arch}`, runs: {} };
const save = () => writeFileSync(out, JSON.stringify(results, null, 1));
const log = (s) => {
	console.log(s);
	appendFileSync(`${out}.log`, `${s}\n`);
};

function run(cli, home, args, cwd) {
	const env = { ...process.env, HOME: home, USERPROFILE: home };
	for (const k of Object.keys(env)) if (k.startsWith("ATOMIC_")) delete env[k];
	const t0 = Date.now();
	const r = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8", timeout: 1800000, windowsHide: true });
	return { rc: r.status, ms: Date.now() - t0, out: `${r.stdout}${r.stderr}`.trim() };
}
function settings(home, store) {
	mkdirSync(join(home, ".atomic", "agent"), { recursive: true });
	writeFileSync(join(home, ".atomic", "agent", "settings.json"), JSON.stringify({ snapshots: { on: true, storage: pathToFileURL(store).href } }));
}
function detachUnder(dir) {
	if (IS_WIN) spawnSync("powershell", ["-NoProfile", "-Command", `Get-Disk | Where-Object { $_.Location -like '${dir}\\*' } | ForEach-Object { Dismount-DiskImage -ImagePath $_.Location | Out-Null }`]);
	else spawnSync("bash", ["-c", `mount | awk '{print $3}' | grep '^${dir}' | sort -r | xargs -n1 hdiutil detach -force >/dev/null 2>&1; true`]);
}

for (const v of variants) {
	const [name, cli] = v.split("=");
	const base = join(root, name);
	detachUnder(base);
	rmSync(base, { recursive: true, force: true });
	const home = join(base, "home");
	const store = join(base, "store");
	settings(home, store);
	const W = join(base, "wt");
	const R = (results.runs[name] = { cli, version: run(cli, home, ["--version"], base).out });
	const bc = run(cli, home, ["snapshots", "base", "create", "--repo", "https://github.com/sindresorhus/slugify.git", "--ref", "main", "--json"], base);
	const baseId = JSON.parse(bc.out.slice(bc.out.indexOf("{"))).base.baseId;
	const ini = run(cli, home, ["snapshots", "init", "--base", baseId, "--worktree", W], base);
	R.init = { rc: ini.rc, ms: ini.ms };
	const t0 = Date.now();
	for (let d = 0; d < 1000; d++) {
		const p = join(W, "many", `d${String(d).padStart(4, "0")}`);
		mkdirSync(p, { recursive: true });
		for (let f = 0; f < 100; f++) writeFileSync(join(p, `f${String(f).padStart(3, "0")}.txt`), "x".repeat(64));
	}
	R.createMs = Date.now() - t0;
	const first = run(cli, home, ["snapshots", "save", "--worktree", W], base);
	R.firstSave = { rc: first.rc, ms: first.ms, line: first.out.split("\n").pop().slice(0, 200) };
	log(`${name}: ${R.version} first save ${first.ms} ms rc=${first.rc}`);
	R.editSave = [];
	for (let i = 0; i < 3; i++) {
		appendFileSync(join(W, "readme.md"), `edit ${i} ${Date.now()}\n`);
		const s = run(cli, home, ["snapshots", "save", "--worktree", W], base);
		R.editSave.push({ rc: s.rc, ms: s.ms, line: s.out.split("\n").pop().slice(0, 200) });
		log(`${name}: edit+save ${i + 1}: ${s.ms} ms rc=${s.rc}`);
	}
	R.idleSave = [];
	for (let i = 0; i < 3; i++) {
		const s = run(cli, home, ["snapshots", "save", "--worktree", W], base);
		R.idleSave.push({ rc: s.rc, ms: s.ms, line: s.out.split("\n").pop().slice(0, 200) });
		log(`${name}: idle save ${i + 1}: ${s.ms} ms rc=${s.rc}`);
	}
	const st = run(cli, home, ["snapshots", "status", "--worktree", W, "--json"], base);
	const chain = JSON.parse(st.out.slice(st.out.indexOf("{"))).chain;
	// Release the source worktree so a copy of the same chain can attach on this machine (Windows refuses two at once).
	const sdk = pathToFileURL(join(dirname(cli), "index.js")).href;
	const rel = spawnSync(process.execPath, ["--input-type=module", "-e", `const { saveSnapshot } = await import(${JSON.stringify(sdk)}); const r = await saveSnapshot({ cwd: ${JSON.stringify(W)}, reason: "release" }); console.log(JSON.stringify({ saved: r.saved, code: r.error?.code }));`], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8", windowsHide: true });
	R.release = (rel.stdout || rel.stderr).trim().slice(0, 200);
	R.restore = [];
	for (let i = 0; i < 3; i++) {
		const rh = home;
		const into = join(base, `restored${i}`);
		const r = run(cli, rh, ["snapshots", "restore", "--chain", chain, "--into", into], base);
		R.restore.push({ rc: r.rc, ms: r.ms, line: r.out.split("\n").pop().slice(0, 200) });
		log(`${name}: restore --into ${i + 1}: ${r.ms} ms rc=${r.rc}`);
		// Windows attaches one copy of a chain per machine: detach this copy (its image sits in the image folder) before the next.
		detachUnder(IS_WIN ? join(home, ".atomic", "agent", "snapshot-images") : into);
	}
	save();
}
save();
log("T7187_DONE");
