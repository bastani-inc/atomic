// t7271.mjs ROOT OUT CLI : macOS turn-end saves while a program keeps writing. For each engine (auto, content): 20 SDK
// saveSnapshot({ reason: "turn-end" }) calls on the same deterministic edits; for auto, every generation is forked into its
// own folder, its files checked, and its image checked read-only with fsck_apfs. Records engine, ms, bytes per save.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync, closeSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const [root, out, cli] = process.argv.slice(2);
const sdk = pathToFileURL(join(dirname(cli), "index.js")).href;
const results = { platform: `${process.platform}-${process.arch}`, engines: {} };
const log = (s) => {
	console.log(s);
	appendFileSync(`${out}.log`, `${s}\n`);
};
const flush = () => writeFileSync(out, JSON.stringify(results, null, 1));
const sh = (cmd) => spawnSync("bash", ["-c", cmd], { encoding: "utf8", timeout: 600000 });
function run(home, args, cwd) {
	const t0 = Date.now();
	const r = spawnSync(process.execPath, [cli, ...args], { cwd, env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 900000 });
	return { rc: r.status, ms: Date.now() - t0, out: `${r.stdout}${r.stderr}`.trim() };
}
function sdkSave(home, wt) {
	const js = `const { saveSnapshot } = await import(${JSON.stringify(sdk)}); const r = await saveSnapshot({ cwd: ${JSON.stringify(wt)}, reason: "turn-end" }); console.log("REPORT" + JSON.stringify(r));`;
	const t0 = Date.now();
	const r = spawnSync(process.execPath, ["--input-type=module", "-e", js], { cwd: dirname(wt), env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 900000 });
	const line = `${r.stdout}`.split("\n").find((l) => l.startsWith("REPORT"));
	const rep = line ? JSON.parse(line.slice(6)) : { saved: false, error: { code: "no-report", message: `${r.stdout}${r.stderr}`.slice(-600) } };
	return { wall: Date.now() - t0, rep };
}
function xorshift(seed) {
	let x = seed >>> 0 || 1;
	return () => {
		x ^= x << 13;
		x >>>= 0;
		x ^= x >>> 17;
		x ^= x << 5;
		x >>>= 0;
		return x;
	};
}
function bytes(seed, n) {
	const r = xorshift(seed);
	const b = Buffer.alloc(n);
	for (let i = 0; i < n; i += 4) b.writeUInt32LE(r(), i);
	return b;
}
const sha = (b) => createHash("sha256").update(b).digest("hex").slice(0, 16);
const MiB = 1024 * 1024;
const ROUNDS = 20;
// Disk activity once a second for the whole run, to line up slow saves with what the disk was doing.
const iostat = spawn("bash", ["-c", `iostat -d -w 1 | while read -r l; do echo "$(date -u +%H:%M:%S) $l"; done > ${JSON.stringify(`${out}.iostat`)}`], { stdio: "ignore", detached: true });

for (const engine of ["auto", "content"]) {
	const base = join(root, engine);
	sh(`mount | awk '{print $3}' | grep '^${base}' | sort -r | xargs -n1 hdiutil detach -force >/dev/null 2>&1; true`);
	rmSync(base, { recursive: true, force: true });
	const home = join(base, "home");
	mkdirSync(join(home, ".atomic", "agent"), { recursive: true });
	const snapshots = { on: true, storage: pathToFileURL(join(base, "store")).href, imageDir: join(base, "images"), baseCacheDir: join(base, "bases") };
	if (engine === "content") snapshots.engine = "content";
	writeFileSync(join(home, ".atomic", "agent", "settings.json"), JSON.stringify({ snapshots }));
	const R = (results.engines[engine] = { saves: [], forks: [] });
	const bc = run(home, ["snapshots", "base", "create", "--repo", "https://github.com/sindresorhus/slugify.git", "--ref", "main", "--json"], base);
	const baseId = JSON.parse(bc.out.slice(bc.out.indexOf("{"))).base.baseId;
	const W = join(base, "wt");
	const ini = run(home, ["snapshots", "init", "--base", baseId, "--worktree", W], base);
	const st = run(home, ["snapshots", "status", "--worktree", W], base);
	R.status = st.out.split("\n").filter((l) => /Image format|Engine|Turn-end/.test(l));
	log(`${engine}: init rc=${ini.rc} ${ini.ms} ms; ${R.status.join(" | ")}`);
	let big = bytes(1, 64 * MiB);
	writeFileSync(join(W, "big.bin"), big);
	const first = sdkSave(home, W);
	R.first = { saved: first.rep.saved, generation: first.rep.generation, engine: first.rep.engine, ms: first.rep.ms, uploadedBytes: first.rep.uploadedBytes, error: first.rep.error?.code };
	log(`${engine}: first save ${JSON.stringify(R.first)}`);
	mkdirSync(join(W, "writer"), { recursive: true });
	const writer = spawn("bash", ["-c", `i=0; while true; do i=$((i+1)); echo "w $i $(date +%s.%N)" > ${JSON.stringify(join(W, "writer"))}/w-$((i % 500)).txt; echo "$i" >> ${JSON.stringify(join(W, "writer", "log.txt"))}; sleep 0.02; done`], { stdio: "ignore", detached: true });
	const expect = [];
	for (let i = 1; i <= ROUNDS; i++) {
		writeFileSync(join(W, `e${i}.txt`), bytes(1000 + i, 64 * 1024));
		const patch = bytes(2000 + i, MiB);
		patch.copy(big, (i * 3 * MiB) % (63 * MiB));
		const fd = openSync(join(W, "big.bin"), "r+");
		writeSync(fd, patch, 0, MiB, (i * 3 * MiB) % (63 * MiB));
		closeSync(fd);
		const startedAt = new Date().toISOString().slice(11, 19);
		const s = sdkSave(home, W);
		const rec = { i, startedAt, wallMs: s.wall, saved: s.rep.saved, generation: s.rep.generation, engine: s.rep.engine, fallbackReason: s.rep.fallbackReason, ms: s.rep.ms, diffDataBytes: s.rep.diffDataBytes, uploadedBytes: s.rep.uploadedBytes, unchanged: s.rep.unchanged, error: s.rep.error ? `${s.rep.error.code}: ${String(s.rep.error.message).slice(0, 300)}` : undefined };
		R.saves.push(rec);
		expect.push({ i, generation: s.rep.generation, big: sha(big) });
		log(`${engine}: save ${i}: ${JSON.stringify(rec)}`);
		flush();
	}
	process.kill(-writer.pid, "SIGKILL");
	R.writerLines = readFileSync(join(W, "writer", "log.txt"), "utf8").split("\n").length;
	R.mountedAfter = sh(`mount | grep -c " on ${W} "`).stdout.trim();
	if (engine !== "auto") continue;
	const chain = JSON.parse(run(home, ["snapshots", "status", "--worktree", W, "--json"], base).out.replace(/^[^{]*/, "")).chain;
	for (const e of expect) {
		if (!e.generation) continue;
		const into = join(base, `r${e.generation}`);
		const f = run(home, ["snapshots", "fork", "--from-chain", chain, "--generation", String(e.generation), "--into", into], base);
		const rec = { generation: e.generation, forkRc: f.rc, forkMs: f.ms, forkOut: f.rc ? f.out.slice(-300) : undefined };
		if (f.rc === 0) {
			let ok = 0;
			for (let j = 1; j <= e.i; j++) if (existsSync(join(into, `e${j}.txt`)) && sha(readFileSync(join(into, `e${j}.txt`))) === sha(bytes(1000 + j, 64 * 1024))) ok++;
			rec.editsEqual = `${ok}/${e.i}`;
			rec.bigEqual = existsSync(join(into, "big.bin")) && sha(readFileSync(join(into, "big.bin"))) === e.big;
			rec.writerFiles = sh(`ls ${JSON.stringify(join(into, "writer"))} 2>/dev/null | wc -l`).stdout.trim();
			const info = sh("hdiutil info").stdout.split(/={10,}/).find((blk) => blk.includes(` ${into}`) || blk.includes(`\t${into}`));
			const image = info?.match(/image-path\s*:\s*(.+)/)?.[1]?.trim();
			rec.image = image;
			sh(`hdiutil detach ${JSON.stringify(into)} >/dev/null 2>&1 || hdiutil detach ${JSON.stringify(into)} -force >/dev/null 2>&1`);
			if (image) {
				const att = sh(`hdiutil attach -readonly -nomount -noverify ${JSON.stringify(image)}`).stdout;
				const part = att.match(/(\/dev\/disk\d+s\d+)\s+Apple_APFS/)?.[1];
				const whole = att.match(/^(\/dev\/disk\d+)\s/m)?.[1];
				const fsck = part ? sh(`fsck_apfs -n ${part.replace("/dev/disk", "/dev/rdisk")} 2>&1`) : { status: -1, stdout: att };
				rec.fsckRc = fsck.status;
				rec.fsck = `${fsck.stdout}${fsck.stderr ?? ""}`.split("\n").filter((l) => /OK|error|warning|corrupt|invalid/i.test(l)).slice(-3);
				if (whole) sh(`hdiutil detach ${whole} >/dev/null 2>&1 || hdiutil detach ${whole} -force >/dev/null 2>&1`);
			}
		}
		R.forks.push(rec);
		log(`fork gen ${e.generation}: ${JSON.stringify(rec)}`);
		rmSync(into, { recursive: true, force: true });
		flush();
	}
}
const sum = (eng, k) => results.engines[eng]?.saves.reduce((a, s) => a + (s[k] ?? 0), 0);
results.summary = {
	autoSaved: results.engines.auto?.saves.filter((s) => s.saved).length,
	contentSaved: results.engines.content?.saves.filter((s) => s.saved).length,
	autoEngines: [...new Set(results.engines.auto?.saves.map((s) => s.engine))],
	autoUploaded: sum("auto", "uploadedBytes"),
	contentUploaded: sum("content", "uploadedBytes"),
	autoMs: results.engines.auto?.saves.map((s) => s.ms),
	contentMs: results.engines.content?.saves.map((s) => s.ms),
	forksFsckClean: results.engines.auto?.forks.filter((f) => f.fsckRc === 0).length,
	forksEqual: results.engines.auto?.forks.filter((f) => f.bigEqual && f.editsEqual?.split("/")[0] === f.editsEqual?.split("/")[1]).length,
};
flush();
log(`SUMMARY ${JSON.stringify(results.summary)}`);
try {
	process.kill(-iostat.pid, "SIGKILL");
} catch {}
log("T7271_DONE");
