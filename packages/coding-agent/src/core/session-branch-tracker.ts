import type { SessionEntry } from "./session-manager-types.ts";

/** What an internal incremental branch reader inspects on a session manager. */
export interface TrackedSessionBranch {
	getBranch(): SessionEntry[];
	getSessionId?(): string;
	getLeafId?(): string | null;
	hasFullHistory?(): boolean;
}

const sessionChangeVersion = Symbol.for("@bastani/atomic/session-manager/change-version@1");
const sessionActiveBranch = Symbol.for("@bastani/atomic/session-manager/active-branch@1");

function changeVersionOf(session: TrackedSessionBranch): number | undefined {
	const read = (session as unknown as Record<symbol, unknown>)[sessionChangeVersion];
	return typeof read === "function" ? (read as () => number).call(session) : undefined;
}

function activeBranchOf(session: TrackedSessionBranch): readonly SessionEntry[] | undefined {
	const read = (session as unknown as Record<symbol, unknown>)[sessionActiveBranch];
	return typeof read === "function" ? (read as () => readonly SessionEntry[]).call(session) : undefined;
}

function startsWith(branch: readonly SessionEntry[], prefix: readonly SessionEntry[]): boolean {
	if (branch.length < prefix.length) return false;
	for (let index = 0; index < prefix.length; index++) if (branch[index] !== prefix[index]) return false;
	return true;
}

/**
 * Fold a session manager's active branch incrementally as entries are appended, avoiding repeated full-branch copies
 * and rescans on hot turn and admission paths.
 */
export class SessionBranchTracker<TState> {
	private last:
		| {
				readonly session: TrackedSessionBranch;
				readonly sessionId: string | undefined;
				readonly fullHistory: boolean | undefined;
				leafId: string | null | undefined;
				changeVersion: number | undefined;
				branch: readonly SessionEntry[];
				readonly liveView: boolean;
				scanned: number;
				readonly state: TState;
		  }
		| undefined;

	private readonly create: () => TState;
	private readonly apply: (state: TState, entry: SessionEntry) => void;

	constructor(create: () => TState, apply: (state: TState, entry: SessionEntry) => void) {
		this.create = create;
		this.apply = apply;
	}

	read(session: TrackedSessionBranch): TState {
		const sessionId = session.getSessionId?.();
		const fullHistory = session.hasFullHistory?.();
		const leafId = session.getLeafId?.();
		const changeVersion = changeVersionOf(session);
		const last = this.last;
		const same =
			last !== undefined &&
			last.session === session &&
			last.sessionId === sessionId &&
			last.fullHistory === fullHistory;
		if (
			same &&
			fullHistory === true &&
			leafId !== undefined &&
			last.leafId === leafId &&
			changeVersion !== undefined &&
			last.changeVersion === changeVersion
		) {
			return last.state;
		}
		const live = activeBranchOf(session);
		const liveView = live !== undefined;
		const branch = live ?? session.getBranch();
		if (
			same &&
			last.liveView === liveView &&
			(liveView ? branch === last.branch && last.scanned <= branch.length : startsWith(branch, last.branch))
		) {
			const from = liveView ? last.scanned : last.branch.length;
			try {
				for (let index = from; index < branch.length; index++) {
					this.apply(last.state, branch[index]!);
				}
			} catch (error) {
				this.last = undefined;
				throw error;
			}
			last.leafId = leafId;
			last.changeVersion = changeVersion;
			last.branch = branch;
			last.scanned = branch.length;
			return last.state;
		}
		const state = this.create();
		for (let index = 0; index < branch.length; index++) {
			this.apply(state, branch[index]!);
		}
		this.last = {
			session,
			sessionId,
			fullHistory,
			leafId,
			changeVersion,
			branch,
			liveView,
			scanned: branch.length,
			state,
		};
		return state;
	}
}
