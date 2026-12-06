// d8.mjs CONFIG.json : an edit made after the system clock steps back must be saved and must restore elsewhere.
// CONFIG: { label, root, out, storage, settings{imageDir,baseCacheDir}, env{}, prepCommands[[...]], repo, ref,
//   stepSeconds, stepBack: "shell command with {EPOCH} (target unix seconds) and {SECONDS}", restoreClock: "shell command" }
import { execSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IS_WIN, agentDirOf, cellEnv, firstJson, log, mkdirSync, newCli, releaseWorktree, runCli, sleep } from "./lib.mjs";

const cfg = JSON.parse(readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, ""));
const cli = newCli();
const L = (s) => log(join(cfg.out, `d8-${cfg.label}.log`), s);
const J = (o) => log(join(cfg.out, `d8-${cfg.label}.jsonl`), JSON.stringify(o));
const step = cfg.stepSeconds ?? 45;
const mk = (name, settings) => {
	const home = join(cfg.root, name);
	rmSync(home, { recursive: true, force: true });
	const ag = agentDirOf(home);
	mkdirSync(ag, { recursive: true });
	writeFileSync(join(ag, "settings.json"), JSON.stringify({ snapshots: { on: true, storage: cfg.storage, ...settings } }, null, 2));
	const env = cellEnv(home, cfg.env ?? {});
	return (args, t = 1800000) => {
		const r = runCli(cli, args, { cwd: cfg.root, env, timeoutMs: t });
		const j = firstJson(r.out) ?? firstJson(r.err);
		J({ label: cfg.label, home: name, step: args.slice(0, 2).join(" "), rc: r.rc, ms: r.ms, json: j && JSON.stringify(j).slice(0, 1200), text: j ? undefined : (r.out + r.err).trim().slice(-600) });
		return { ...r, j };
	};
};
mkdirSync(cfg.root, { recursive: true });
const A = mk("home-A", cfg.settings);
const B = mk("home-B", { ...cfg.settings, ...(cfg.settingsB ?? {}) });
for (const c of cfg.prepCommands ?? []) {
	A(c, 600000);
	B(c, 600000);
}
const W = join(cfg.root, "wt-A");
const W2 = join(cfg.root, "wt-B");
const out = { label: cfg.label, stepSeconds: step };
const b = A(["snapshots", "base", "create", "--repo", cfg.repo, "--ref", cfg.ref ?? "main", "--json"]);
const baseId = b.j?.base?.baseId ?? b.j?.baseId;
const ini = A(["snapshots", "init", "--base", String(baseId), "--worktree", W, "--json"]);
out.init = ini.rc;
writeFileSync(join(W, "f.txt"), "v1\n");
await sleep(400);
const s1 = A(["snapshots", "save", "--worktree", W, "--json"]);
out.save1 = { rc: s1.rc, saved: s1.j?.saved, generation: s1.j?.generation, unchanged: s1.j?.unchanged };
const chain = A(["snapshots", "status", "--worktree", W, "--json"]).j?.chain;
out.chain = chain;
out.clockBefore = new Date().toISOString();
const target = Math.floor(Date.now() / 1000) - step;
try {
	execSync(cfg.stepBack.replaceAll("{EPOCH}", String(target)).replaceAll("{SECONDS}", String(step)), { stdio: "pipe", timeout: 60000 });
} catch (e) {
	out.stepError = String(e.stderr || e.message).slice(0, 300);
}
out.clockAfterStep = new Date().toISOString();
try {
	writeFileSync(join(W, "f.txt"), "v2 written after the clock stepped back\n");
	writeFileSync(join(W, "new.txt"), "new file after the step\n");
	await sleep(400);
	const h = A(["snapshots", "head", "--worktree", W, "--json"]);
	out.headAfterWrite = { rc: h.rc, saved: h.j?.saved ?? h.j?.head?.saved };
	const s2 = A(["snapshots", "save", "--worktree", W, "--json"]);
	out.save2 = { rc: s2.rc, saved: s2.j?.saved, generation: s2.j?.generation, unchanged: s2.j?.unchanged, uploadedBytes: s2.j?.uploadedBytes };
} finally {
	try {
		execSync(cfg.restoreClock.replaceAll("{SECONDS}", String(step)), { stdio: "pipe", timeout: 120000 });
	} catch (e) {
		out.restoreError = String(e.stderr || e.message).slice(0, 300);
	}
	out.clockRestored = new Date().toISOString();
}
if (IS_WIN) out.releaseA = releaseWorktree(W, cellEnv(join(cfg.root, "home-A"), cfg.env ?? {}));
const r = B(["snapshots", "restore", "--chain", String(chain), "--into", W2, "--json"]);
out.restoreB = { rc: r.rc, generation: r.j?.generation, status: r.j?.status };
try {
	out.restoredContent = readFileSync(join(W2, "f.txt"), "utf8").trim();
} catch {
	out.restoredContent = "MISSING";
}
try {
	out.restoredNewFile = readFileSync(join(W2, "new.txt"), "utf8").trim();
} catch {
	out.restoredNewFile = "MISSING";
}
out.dataLoss = out.restoredContent !== "v2 written after the clock stepped back" || out.restoredNewFile === "MISSING";
out.verdict = !out.stepError && !out.dataLoss && out.save2?.unchanged !== true ? "PASS" : "FAIL";
J(out);
L(`${out.verdict} D8 ${cfg.label}: step ${out.clockBefore} -> ${out.clockAfterStep}; save2 ${JSON.stringify(out.save2)}; restored f.txt="${out.restoredContent}" new.txt=${out.restoredNewFile === "MISSING" ? "MISSING" : "ok"}${out.stepError ? ` stepError=${out.stepError}` : ""}`);
process.exit(0);
