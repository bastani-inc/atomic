import type { AssistantMessage } from "@bastani/atomic-ai";
import type { ToolGroupFamily, ToolGroupRole } from "./tool-block.ts";

export type ToolGroupMemberState = "pending" | "done" | "failed" | "background";
/**
 * Takes a call's place in its group. A call folded into a group (`hidden`) also gets what stands for the group's first
 * call, as it was appended or bound, so that it can tell whether that call still stands for it. `provisional` is true
 * for a finished call drawn on its own that a call still running may yet fold into a group.
 */
export type ToolGroupRoleSink = (role: ToolGroupRole, head: object | undefined, provisional: boolean) => void;

/** The first call of the group a folded call is in, as the folded call's drawing needs it. */
export interface ToolGroupHead {
	/** Whether the first call is expanded; undefined once it is no longer drawn. */
	isExpanded(): boolean | undefined;
}

/**
 * Whether a call folded into a group is drawn, and takes clicks, on its own: a click left it at another expansion than
 * the group's first call, so that call's summary or rows do not stand for it. A call with no first call to compare
 * with is drawn as its group draws it.
 */
export function drawsApartFromGroup(role: ToolGroupRole, expanded: boolean, head: ToolGroupHead | undefined): boolean {
	if (role.kind !== "hidden" || head === undefined) return false;
	const headExpanded = head.isExpanded();
	return headExpanded === undefined || headExpanded !== expanded;
}

interface ToolGroupMember {
	readonly id: string;
	readonly family: ToolGroupFamily | undefined;
	readonly barrierBefore: boolean;
	state: ToolGroupMemberState;
	/** The call's result carries images, which its group's summary names instead of drawing them. */
	images: boolean;
	role: ToolGroupRole;
	/** The group's first call, for a call folded into it. */
	head: ToolGroupMember | undefined;
	provisional: boolean;
	/** The role, head or provisional flag changed since the sink last got them. */
	unsent: boolean;
	apply: ToolGroupRoleSink;
	/** What stands for the call where it is drawn: its row or its entry. */
	handle: object | undefined;
}

const STANDALONE: ToolGroupRole = { kind: "standalone" };
const HIDDEN: ToolGroupRole = { kind: "hidden" };

function isJoinable(state: ToolGroupMemberState): boolean {
	return state === "done" || state === "pending";
}

export function toolGroupFamily(toolName: string, groupBash: boolean): ToolGroupFamily | undefined {
	switch (toolName) {
		case "read":
			return "read";
		case "search":
		case "grep":
			return "search";
		case "find":
			return "find";
		case "ls":
			return "list";
		case "bash":
			return groupBash ? "bash" : undefined;
		default:
			return undefined;
	}
}

/** Whether a call's result carries an image its row would draw. */
export function toolResultHasImages(result: { readonly content?: readonly unknown[] } | undefined): boolean {
	return (
		result?.content?.some(
			(block) =>
				typeof block === "object" &&
				block !== null &&
				"type" in block &&
				block.type === "image" &&
				"data" in block &&
				Boolean(block.data) &&
				"mimeType" in block &&
				Boolean(block.mimeType),
		) ?? false
	);
}

export function toolResultGroupState(result: { readonly details?: unknown }, isError: boolean): ToolGroupMemberState {
	if (isError) return "failed";
	const details = result.details;
	if (typeof details !== "object" || details === null || !("observation" in details)) return "done";
	const observation = details.observation;
	return typeof observation === "object" &&
		observation !== null &&
		"kind" in observation &&
		observation.kind === "yielded"
		? "background"
		: "done";
}

export interface AssistantCallBreaks {
	readonly breakBefore: ReadonlySet<string>;
	readonly trailing: boolean;
}

export function assistantCallBreaks(content: AssistantMessage["content"], carried: boolean): AssistantCallBreaks {
	const breakBefore = new Set<string>();
	let visible = carried;
	for (const item of content) {
		if (item.type === "toolCall") {
			if (visible) breakBefore.add(item.id);
			visible = false;
		} else if (
			(item.type === "text" && item.text.trim().length > 0) ||
			(item.type === "thinking" && item.thinking.trim().length > 0)
		)
			visible = true;
	}
	return { breakBefore, trailing: visible };
}

export function sameToolGroupRole(left: ToolGroupRole | undefined, right: ToolGroupRole | undefined): boolean {
	const a = left ?? STANDALONE;
	const b = right ?? STANDALONE;
	if (a.kind !== b.kind) return false;
	if (a.kind !== "head" || b.kind !== "head") return true;
	return (
		(a.running === true) === (b.running === true) &&
		a.clauses.length === b.clauses.length &&
		a.clauses.every(
			(clause, index) =>
				clause.family === b.clauses[index]?.family &&
				clause.count === b.clauses[index]?.count &&
				(clause.images ?? 0) === (b.clauses[index]?.images ?? 0),
		)
	);
}

/** Whether `role` draws a group with a call still running, which animates until every call settles. */
export function isRunningGroup(role: ToolGroupRole): boolean {
	return role.kind === "head" && role.running === true;
}

export function toolGroupRoleKey(role: ToolGroupRole | undefined): string {
	if (role === undefined || role.kind === "standalone") return "standalone";
	if (role.kind === "hidden") return "hidden";
	const clauses = role.clauses
		.map((clause) => `${clause.family}=${clause.count}${clause.images ? `/${clause.images}` : ""}`)
		.join(",");
	return role.running === true ? `head:${clauses}:running` : `head:${clauses}`;
}

export class ToolGroupTracker {
	private readonly groupBash: boolean;
	private run: ToolGroupMember[] = [];
	private readonly members = new Map<string, ToolGroupMember>();
	private barrierPending = false;

	constructor(options: { readonly groupBash?: boolean } = {}) {
		this.groupBash = options.groupBash ?? false;
	}

	/** Adds the call `id` after the calls already tracked; `images` says its result carries images. */
	append(
		id: string,
		toolName: string,
		state: ToolGroupMemberState,
		apply: ToolGroupRoleSink,
		handle?: object,
		images = false,
	): void {
		const existing = this.members.get(id);
		if (existing !== undefined) {
			existing.apply = apply;
			this.rehandle(existing, handle);
			existing.state = state;
			existing.images = images;
			this.reclassify();
			return;
		}
		const member: ToolGroupMember = {
			id,
			family: toolGroupFamily(toolName, this.groupBash),
			barrierBefore: this.barrierPending && this.run.length > 0,
			state,
			images,
			role: STANDALONE,
			head: undefined,
			provisional: false,
			unsent: false,
			apply,
			handle,
		};
		this.barrierPending = false;
		this.run.push(member);
		this.members.set(id, member);
		this.reclassify();
		this.compact();
	}

	/** The call `id` changed state; `images` says its result carries images. */
	settle(id: string, state: ToolGroupMemberState, images = false): void {
		const member = this.members.get(id);
		if (member === undefined || (member.state === state && member.images === images)) return;
		member.state = state;
		member.images = images;
		this.reclassify();
		this.compact();
	}

	bind(id: string, apply: ToolGroupRoleSink, handle?: object): void {
		const member = this.members.get(id);
		if (member === undefined) return;
		member.apply = apply;
		this.rehandle(member, handle);
		apply(member.role, member.head?.handle, member.provisional);
	}

	/** What now stands for `member`; the calls folded into its group get it too. */
	private rehandle(member: ToolGroupMember, handle: object | undefined): void {
		if (handle === undefined || member.handle === handle) return;
		member.handle = handle;
		if (member.role.kind !== "head") return;
		for (const folded of this.run) if (folded.head === member) folded.apply(folded.role, handle, folded.provisional);
	}

	break(): void {
		if (this.run.length === 0) return;
		if (this.run.every((member) => member.state !== "pending")) this.reset();
		else this.barrierPending = true;
	}

	reset(): void {
		this.run = [];
		this.members.clear();
		this.barrierPending = false;
	}

	private compact(): void {
		let settledPrefix = 0;
		for (let index = 0; index < this.run.length; index += 1) {
			const member = this.run[index];
			if (member === undefined) break;
			if (index > 0 && member.barrierBefore) settledPrefix = index;
			if (member.state === "pending") break;
		}
		for (const member of this.run.splice(0, settledPrefix)) this.members.delete(member.id);
	}

	private reclassify(): void {
		let start = 0;
		for (let index = 0; index <= this.run.length; index += 1) {
			const member = this.run[index];
			if (member?.barrierBefore && index > start) {
				this.assignSegment(start, index);
				start = index;
			}
			if (member !== undefined && member.family !== undefined && isJoinable(member.state)) continue;
			this.assignSegment(start, index);
			if (member !== undefined) this.assign(member, STANDALONE);
			start = index + 1;
		}
		this.markProvisional();
		for (const member of this.run) {
			if (!member.unsent) continue;
			member.unsent = false;
			member.apply(member.role, member.head?.handle, member.provisional);
		}
	}

	/**
	 * A finished call drawn on its own is provisional while a call it could still be grouped with is running: one next
	 * to it, or next to it through other finished or running calls of a family that groups, with no barrier between.
	 */
	private markProvisional(): void {
		let start = 0;
		for (let index = 0; index <= this.run.length; index += 1) {
			const member = this.run[index];
			const joinable = member !== undefined && member.family !== undefined && isJoinable(member.state);
			if (joinable && !(member.barrierBefore && index > start)) continue;
			const window = this.run.slice(start, index);
			const running = window.some((candidate) => candidate.state === "pending");
			for (const candidate of window)
				this.setProvisional(
					candidate,
					running && candidate.state === "done" && candidate.role.kind === "standalone",
				);
			if (!joinable) {
				if (member !== undefined) this.setProvisional(member, false);
				start = index + 1;
			} else start = index;
		}
	}

	private setProvisional(member: ToolGroupMember, provisional: boolean): void {
		if (member.provisional === provisional) return;
		member.provisional = provisional;
		member.unsent = true;
	}

	/**
	 * Groups the calls of `run[start..end)`, a run of calls of families that group with no barrier between them, under
	 * its first call: one call alone is a group of one, so that it does not change shape when the next call joins, and
	 * a call still running is in its group from the start rather than drawn on its own until it finishes.
	 */
	private assignSegment(start: number, end: number): void {
		const first = this.run[start];
		if (first === undefined || end <= start) return;
		const clauses: { family: ToolGroupFamily; count: number; images?: number }[] = [];
		let running = false;
		for (let index = start; index < end; index += 1) {
			const member = this.run[index];
			if (member === undefined || member.family === undefined) continue;
			if (member.state === "pending") running = true;
			let clause = clauses.find((candidate) => candidate.family === member.family);
			if (clause) clause.count += 1;
			else {
				clause = { family: member.family, count: 1 };
				clauses.push(clause);
			}
			if (member.images) clause.images = (clause.images ?? 0) + 1;
		}
		this.assign(first, running ? { kind: "head", clauses, running } : { kind: "head", clauses });
		for (let index = start + 1; index < end; index += 1) {
			const member = this.run[index];
			if (member !== undefined) this.assign(member, HIDDEN, first);
		}
	}

	private assign(member: ToolGroupMember, role: ToolGroupRole, head?: ToolGroupMember): void {
		if (sameToolGroupRole(member.role, role) && member.head === head) return;
		member.role = role;
		member.head = head;
		member.unsent = true;
	}
}
