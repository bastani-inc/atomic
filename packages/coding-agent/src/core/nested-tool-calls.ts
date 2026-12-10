import type {
	AgentToolCall,
	AgentToolCallOutcome,
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@bastani/atomic-agent-core";
import type { JsonObject, NestedToolCallRecord, NestedToolCalls, Usage } from "@bastani/atomic-ai";
import { combineUsage } from "./usage-totals.ts";

export const NESTED_CALL_LIMITS = {
	maxCalls: 256,
	maxArgumentBytesPerCall: 8 * 1024,
	maxArgumentBytesTotal: 32 * 1024,
	maxErrorChars: 500,
} as const;
const encoder = new TextEncoder();
export interface NestedCallSummary {
	calls: NestedToolCalls | undefined;
	usage: Usage | undefined;
}

/** Bounded session record. Tool output is deliberately not retained. */
export class NestedCallRecorder {
	private calls: NestedToolCallRecord[] = [];
	private startedAt = new Map<NestedToolCallRecord, number>();
	private complete = true;
	private argumentBytes = 0;
	private usage: Usage | undefined;
	start(toolCall: AgentToolCall): NestedToolCallRecord | undefined {
		if (this.calls.length >= NESTED_CALL_LIMITS.maxCalls) {
			this.complete = false;
			return undefined;
		}
		const record: NestedToolCallRecord = { id: toolCall.id, name: toolCall.name, status: "unfinished" };
		const json = JSON.stringify(toolCall.arguments ?? {});
		const bytes = encoder.encode(json).length;
		if (
			bytes > NESTED_CALL_LIMITS.maxArgumentBytesPerCall ||
			this.argumentBytes + bytes > NESTED_CALL_LIMITS.maxArgumentBytesTotal
		) {
			record.argumentsBytes = bytes;
			this.complete = false;
		} else {
			record.arguments = JSON.parse(json) as JsonObject;
			this.argumentBytes += bytes;
		}
		this.calls.push(record);
		this.startedAt.set(record, performance.now());
		return record;
	}
	finish(record: NestedToolCallRecord | undefined, isError: boolean, errorText: string): void {
		if (!record) return;
		record.status = isError ? "error" : "ok";
		record.durationMs = Math.round(performance.now() - (this.startedAt.get(record) ?? performance.now()));
		this.startedAt.delete(record);
		if (isError && errorText) record.error = errorText.slice(0, NESTED_CALL_LIMITS.maxErrorChars);
	}
	addUsage(usage: Usage): void {
		this.usage = this.usage ? combineUsage(this.usage, usage) : usage;
	}
	get totalUsage(): Usage | undefined {
		return this.usage;
	}
	snapshot(): NestedToolCalls | undefined {
		if (this.calls.length === 0 && this.complete) return undefined;
		const calls = this.calls.map((call) => ({ ...call }));
		return { calls, complete: this.complete && calls.every((call) => call.status !== "unfinished") };
	}
}

export interface NestedToolCallOptions {
	signal?: AbortSignal;
	onUpdate?: AgentToolUpdateCallback;
}
export type NestedToolExecutionEvent =
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown; parentToolCallId: string }
	| {
			type: "tool_execution_update";
			toolCallId: string;
			toolName: string;
			args: unknown;
			partialResult: AgentToolResult<unknown>;
			parentToolCallId: string;
	  }
	| {
			type: "tool_execution_end";
			toolCallId: string;
			toolName: string;
			result: AgentToolResult<unknown>;
			isError: boolean;
			durationMs?: number;
			parentToolCallId: string;
	  };
export interface NestedToolCallHost {
	runToolCall(
		toolCall: AgentToolCall,
		parentToolCallId: string,
		signal: AbortSignal | undefined,
		onUpdate: (partialResult: AgentToolResult<unknown>) => Promise<void>,
	): Promise<AgentToolCallOutcome>;
	emit(event: NestedToolExecutionEvent): Promise<void>;
}
interface CallScope {
	recorder: NestedCallRecorder;
}
/** The run of the calling tool a nested call belongs to: the run's own signal, and whether the run already returned. */
export interface NestedCallRun {
	readonly signal: AbortSignal;
	readonly returned: boolean;
}
function textOf(result: AgentToolResult<unknown>): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

/** Nested execution retains Atomic's session scheduler rather than maintaining a competing lock. */
export class NestedToolCallRunner {
	/** The record the result of a call takes, by its call id, and the scope of a nested call while it runs. */
	private scopes = new Map<string, CallScope>();
	/**
	 * Per run of a calling tool, the scope its nested calls record into, also after its result took the record: two runs
	 * with the same call id never share one.
	 */
	private runs = new WeakMap<AbortSignal, CallScope>();
	/** The number of the last nested call: each nested call id is unique in the session. */
	private lastId = 0;
	private host: NestedToolCallHost;
	constructor(host: NestedToolCallHost) {
		this.host = host;
	}
	async execute(
		callerId: string,
		name: string,
		args: unknown,
		options: NestedToolCallOptions = {},
		run?: NestedCallRun,
	): Promise<AgentToolCallOutcome> {
		let scope = run === undefined ? undefined : this.runs.get(run.signal);
		if (!scope) {
			// A run that already returned, such as a script in the background, records into a scope no result takes.
			scope = (run?.returned === true ? undefined : this.scopes.get(callerId)) ?? {
				recorder: new NestedCallRecorder(),
			};
			if (run?.returned !== true) this.scopes.set(callerId, scope);
			if (run !== undefined) this.runs.set(run.signal, scope);
		}
		const toolCall: AgentToolCall = {
			type: "toolCall",
			id: `${callerId}/${++this.lastId}`,
			name,
			arguments: (args ?? {}) as AgentToolCall["arguments"],
		};
		const record = scope.recorder.start(toolCall);
		await this.host.emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: name,
			args: toolCall.arguments,
			parentToolCallId: callerId,
		});
		this.scopes.set(toolCall.id, { recorder: scope.recorder });
		let outcome: AgentToolCallOutcome;
		try {
			outcome = await this.host.runToolCall(toolCall, callerId, options.signal, async (partialResult) => {
				options.onUpdate?.(partialResult);
				await this.host.emit({
					type: "tool_execution_update",
					toolCallId: toolCall.id,
					toolName: name,
					args: toolCall.arguments,
					partialResult,
					parentToolCallId: callerId,
				});
			});
		} finally {
			this.scopes.delete(toolCall.id);
		}
		scope.recorder.finish(record, outcome.isError, textOf(outcome.result));
		if (outcome.result.usage) scope.recorder.addUsage(outcome.result.usage);
		await this.host.emit({
			type: "tool_execution_end",
			toolCallId: toolCall.id,
			toolName: name,
			result: outcome.result,
			isError: outcome.isError,
			...(outcome.durationMs === undefined ? {} : { durationMs: outcome.durationMs }),
			parentToolCallId: callerId,
		});
		return outcome;
	}
	takeRecord(toolCallId: string): NestedCallSummary | undefined {
		const scope = this.scopes.get(toolCallId);
		this.scopes.delete(toolCallId);
		return scope ? { calls: scope.recorder.snapshot(), usage: scope.recorder.totalUsage } : undefined;
	}
	clear(): void {
		this.scopes.clear();
	}
}
