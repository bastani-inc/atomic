export interface SubagentLaunchOptions {
	agent: string;
	task?: string;
	context?: "fork" | "fresh";
	model?: string;
	heartbeatMs?: number;
	group?: string | true;
}

export type SubagentRequest =
	| ({ action: "launch" } & SubagentLaunchOptions)
	| { action: "list" }
	| { action: "status"; id?: string }
	| { action: "wait"; id: string; budgetMs?: number }
	| { action: "resume"; id: string; message?: string }
	| { action: "pause" | "quit"; id: string };

export interface SubagentSummary {
	name: string;
	description: string;
	scope: string;
	package?: string;
	executable: boolean;
	model?: string;
	defaultContext?: string;
}

export interface SubagentRun {
	childId: string;
	agent: string;
	taskId?: string;
	state: string;
	intercomTarget?: string;
	intercomGroup?: string;
}

export interface SubagentLaunch extends SubagentRun {
	taskId: string;
	state: "admitted" | "queued";
}

export interface SubagentStatus extends SubagentRun {
	resumable: boolean;
	worktreeNote?: string;
	resumeCall?: { action: "resume"; id: string };
}

export type SubagentWaitResult = {
	action: "wait";
	taskId: string;
	childId?: string;
	currentTaskId?: string;
	currentState?: string;
	resumeCall?: { action: "resume"; id: string };
	worktreeNote?: string;
} & (
	| { outcome: "running" | "stopped-waiting"; result?: never }
	| { outcome: "settled"; result: { status: string; output?: string; outputPath?: string; reason?: string } }
);

export type SubagentResponse =
	| { action: "launch"; tasks: (SubagentLaunch | { agent: string; state: "refused"; reason: string })[] }
	| { action: "list"; agents: SubagentSummary[] }
	| { action: "status"; children: SubagentStatus[] }
	| { action: "pause" | "resume" | "quit"; children: SubagentRun[]; worktreeNotes?: string[] }
	| SubagentWaitResult;

export function createSubagentClient(invoke: (request: SubagentRequest) => Promise<SubagentResponse>) {
	async function control(request: Extract<SubagentRequest, { action: "pause" | "resume" | "quit" }>) {
		const response = await invoke(request);
		if (response.action !== request.action || response.children.length !== 1)
			throw new Error(`Expected one subagent for ${request.action}`);
		return response.children[0]!;
	}
	return {
		async list() {
			const response = await invoke({ action: "list" });
			if (response.action !== "list") throw new Error("Expected a subagent list");
			return response.agents;
		},
		async launch(options: SubagentLaunchOptions) {
			const response = await invoke({ ...options, action: "launch" });
			if (response.action !== "launch" || response.tasks.length !== 1)
				throw new Error("Expected one launch receipt");
			const receipt = response.tasks[0]!;
			if (receipt.state === "refused") throw new Error(receipt.reason);
			return receipt;
		},
		async status(id?: string) {
			const response = await invoke({ action: "status", id });
			if (response.action !== "status") throw new Error("Expected subagent status");
			return response.children;
		},
		async wait(id: string, budgetMs?: number) {
			const response = await invoke({ action: "wait", id, budgetMs });
			if (response.action !== "wait") throw new Error("Expected a subagent wait result");
			return response;
		},
		pause: (id: string) => control({ action: "pause", id }),
		quit: (id: string) => control({ action: "quit", id }),
		resume: (id: string, message?: string) => control({ action: "resume", id, message }),
	};
}

export type SubagentClient = ReturnType<typeof createSubagentClient>;
