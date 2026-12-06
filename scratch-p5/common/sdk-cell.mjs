// sdk-cell.mjs CWD SNAPSHOTS_JSON TURNS : one SDK session (createAgentSession) with a faux model; each turn writes a file.
// Prints one line "SDKRESULT <json>": create outcome, snapshotRestore, every snapshot_* event, turn results, status.
// Uses the globally installed @bastani/atomic (P5_GLOBAL_ROOT or `npm root -g`).
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { globalRoot } from "./lib.mjs";

const [cwd, snapJson, turnsArg] = process.argv.slice(2);
const turns = Number(turnsArg ?? 3);
const snapshots = snapJson && snapJson !== "-" ? JSON.parse(snapJson) : undefined;
const root = globalRoot();
const atomic = await import(pathToFileURL(join(root, "@bastani", "atomic", "dist", "index.js")).href);
const compat = await import(pathToFileURL(join(root, "@bastani", "atomic", "node_modules", "@bastani", "atomic-ai", "dist", "compat.js")).href).catch(
	() => import(pathToFileURL(join(root, "@bastani", "atomic-ai", "dist", "compat.js")).href),
);
const { AuthStorage, createAgentSession, ModelRuntime } = atomic;
const faux = compat.registerFauxProvider();
const auth = AuthStorage.inMemory();
await auth.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
const modelRuntime = await ModelRuntime.create({ credentials: auth, modelsPath: null });
const m = faux.getModel();
modelRuntime.registerProvider(m.provider, { baseUrl: m.baseUrl, api: m.api, models: [{ id: m.id, name: m.name, api: m.api, reasoning: m.reasoning, input: m.input, cost: m.cost, contextWindow: m.contextWindow, maxTokens: m.maxTokens, baseUrl: m.baseUrl }] });
const out = { snapshots };
const warnings = [];
const origWarn = console.warn;
const origErr = console.error;
console.warn = (...a) => {
	warnings.push(`warn: ${a.join(" ")}`.slice(0, 600));
};
console.error = (...a) => {
	warnings.push(`error: ${a.join(" ")}`.slice(0, 600));
};
const events = [];
let created;
const t0 = Date.now();
try {
	created = await createAgentSession({ cwd, modelRuntime, model: m, tools: ["read", "write", "edit", "bash"], ...(snapshots ? { snapshots } : {}) });
} catch (e) {
	out.createThrew = { code: e?.code, message: String(e?.message ?? e).slice(0, 800) };
}
out.createMs = Date.now() - t0;
if (created) {
	const { session } = created;
	out.snapshotRestore = created.snapshotRestore;
	session.subscribe((e) => {
		if (String(e.type).startsWith("snapshot")) events.push({ type: e.type, reason: e.reason, saved: e.report?.saved, code: e.report?.error?.code, message: e.report?.error?.message?.slice(0, 500), notice: e.notice, status: e.report?.status });
	});
	const steps = [];
	for (let t = 0; t < turns; t++) {
		steps.push(compat.fauxAssistantMessage([compat.fauxToolCall("write", { path: join(cwd, `p5-sdk-turn-${t}.txt`), content: `turn ${t}\n` })], { stopReason: "toolUse" }));
		steps.push(compat.fauxAssistantMessage([compat.fauxText(`done ${t}`)]));
	}
	faux.setResponses(steps);
	out.turns = [];
	for (let t = 0; t < turns; t++) {
		const s = Date.now();
		try {
			await session.prompt(`turn ${t}: write a file`);
			out.turns.push({ ok: true, ms: Date.now() - s });
		} catch (e) {
			out.turns.push({ ok: false, ms: Date.now() - s, error: String(e).slice(0, 300) });
		}
	}
	await new Promise((r) => setTimeout(r, 1500));
	try {
		const st = await session.snapshots?.status?.();
		out.status = st && { on: st.on, enabled: st.enabled, active: st.active, requested: st.requested, source: st.source, storage: st.storage, chain: st.chain, configError: st.configError, error: st.error, message: st.message };
	} catch (e) {
		out.status = { threw: String(e).slice(0, 300) };
	}
	try {
		const c = await session.close?.(process.env.P5_CLOSE_SAVE ? { snapshots: "save" } : undefined);
		out.close = c === undefined ? "ok" : JSON.stringify(c).slice(0, 300);
	} catch (e) {
		out.close = `threw ${String(e).slice(0, 300)}`;
	}
}
out.events = events;
out.warnings = warnings;
console.warn = origWarn;
console.error = origErr;
console.log(`SDKRESULT ${JSON.stringify(out)}`);
process.exit(0);
