import {
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AgentSession,
	type AgentSessionEvent,
	AuthStorage,
	createAgentSession,
	initSnapshotWorktree,
	ModelRuntime,
	prepareSnapshotBase,
	type SessionManager,
	type SnapshotMountController,
	type SnapshotSdkOptions,
} from "@bastani/atomic";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { SNAPSHOT_POINTER_CUSTOM_TYPE } from "../../packages/coding-agent/src/core/snapshots/index.js";

export const IMAGE_BYTES = 16 * 1024 * 1024;

export type FauxProviderRegistration = ReturnType<typeof registerFauxProvider>;

export const SHELL_TOOL = process.platform === "win32" ? "powershell" : "bash";

export const tempDirs: string[] = [];

export const fauxRegistrations: FauxProviderRegistration[] = [];

export const openSessions: AgentSession[] = [];

export function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

/** Mounts are plain directories and checkpoints are file copies, so no privileges are needed. */
export function fileMountController(): SnapshotMountController {
	const mounted = new Set<string>();
	let clones = 0;
	return {
		async createImage({ imagePath, sizeBytes }) {
			const fd = openSync(imagePath, "w");
			try {
				writeSync(fd, Buffer.alloc(4096, 0x11), 0, 4096, 0);
				writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
			} finally {
				closeSync(fd);
			}
		},
		async mount({ mountPoint }) {
			mkdirSync(mountPoint, { recursive: true });
			mounted.add(mountPoint);
		},
		async unmount({ mountPoint }) {
			mounted.delete(mountPoint);
		},
		async checkpoint({ imagePath }) {
			clones += 1;
			const clonePath = `${imagePath}.checkpoint-${clones}`;
			copyFileSync(imagePath, clonePath);
			return { clonePath, handle: clonePath };
		},
		async release({ handle }) {
			rmSync(String(handle), { force: true });
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
}

export function writeImageBlock(imagePath: string, offset: number, fillByte: number): void {
	const fd = openSync(imagePath, "r+");
	try {
		writeSync(fd, Buffer.alloc(4096, fillByte), 0, 4096, offset);
	} finally {
		closeSync(fd);
	}
}

export interface Workspace {
	readonly root: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly storeDir: string;
	readonly storageUrl: string;
	readonly snapshots: SnapshotSdkOptions;
}

export function newWorkspace(prefix: string): Workspace {
	const root = makeTempDir(prefix);
	const agentDir = join(root, "agent");
	const cwd = join(root, "worktree");
	const storeDir = join(root, "store");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	mkdirSync(storeDir, { recursive: true });
	const storageUrl = pathToFileURL(storeDir).toString();
	return {
		root,
		agentDir,
		cwd,
		storeDir,
		storageUrl,
		snapshots: {
			on: true,
			storage: storageUrl,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes: IMAGE_BYTES,
			mountController: fileMountController(),
		},
	};
}

/** Prepares a base and initializes `cwd` as a snapshot worktree, returning the base and its image path. */
export async function initWorktree(ws: Workspace): Promise<{
	readonly chain: string;
	readonly baseId: string;
	readonly baseRawSha256: string;
	readonly imagePath: string;
}> {
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: IMAGE_BYTES,
		snapshots: ws.snapshots,
		agentDir: ws.agentDir,
		env: {},
	});
	const init = await initSnapshotWorktree({
		cwd: ws.cwd,
		baseId: prepared.base.baseId,
		snapshots: ws.snapshots,
		agentDir: ws.agentDir,
		env: {},
	});
	writeImageBlock(init.imagePath, 4096 * 3, 0x42);
	return {
		chain: init.chain,
		baseId: prepared.base.baseId,
		baseRawSha256: prepared.base.rawSha256,
		imagePath: init.imagePath,
	};
}

export type SnapshotEvent = Extract<AgentSessionEvent, { type: "snapshot_saved" | "snapshot_save_failed" }>;

export async function openSession(
	ws: Workspace,
	options: {
		readonly snapshots?: SnapshotSdkOptions;
		readonly sessionManager?: SessionManager;
		readonly shell?: boolean;
	} = {},
) {
	const faux = registerFauxProvider();
	fauxRegistrations.push(faux);
	const credentials = AuthStorage.inMemory();
	await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(ws.agentDir, "models.json") });
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	const created = await createAgentSession({
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		modelRuntime,
		model,
		...(options.shell === true ? { tools: [SHELL_TOOL] } : { noTools: "all" as const }),
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		...(options.snapshots !== undefined ? { snapshots: options.snapshots } : {}),
		...(options.sessionManager !== undefined ? { sessionManager: options.sessionManager } : {}),
	});
	openSessions.push(created.session);
	const events: SnapshotEvent[] = [];
	created.session.subscribe((event) => {
		if (event.type === "snapshot_saved" || event.type === "snapshot_save_failed") events.push(event);
	});
	return { session: created.session, snapshotRestore: created.snapshotRestore, faux, events };
}

/** One prompt whose first turn asks for a file write, which is what makes a turn end eligible for a snapshot. */
export async function promptWithFileWrite(
	session: AgentSession,
	faux: FauxProviderRegistration,
	text: string,
): Promise<void> {
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("write", { path: "notes.txt", content: text })], { stopReason: "toolUse" }),
		fauxAssistantMessage(`wrote ${text}`),
	]);
	await session.prompt(text);
}

export function lastAssistantText(session: AgentSession): string | undefined {
	const last = session.messages.at(-1);
	if (last?.role !== "assistant") return undefined;
	return last.content
		.filter((block) => block.type === "text")
		.map((block) => (block as { text: string }).text)
		.join("");
}

export function pointerEntries(session: AgentSession): unknown[] {
	return session.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === SNAPSHOT_POINTER_CUSTOM_TYPE)
		.map((entry) => (entry as { data?: unknown }).data);
}

export function storeHead(
	ws: Workspace,
	chain: string,
): { generation: number; snapshotId: string; manifestSha256: string } | undefined {
	const path = join(ws.storeDir, "heads", `${chain}.json`);
	if (!existsSync(path)) return undefined;
	return JSON.parse(readFileSync(path, "utf8")) as { generation: number; snapshotId: string; manifestSha256: string };
}

export function snapshotFoldersUnder(dir: string): string[] {
	return readdirSync(dir).filter((name) => name.startsWith("snapshot-") || name.startsWith(".atomic-save"));
}
