import type { ExtensionContext, SessionEntry } from "@bastani/atomic";

/** What an incremental branch reader inspects on a session manager. */
export type TrackedBranchSession = Pick<ExtensionContext["sessionManager"], "getBranch"> &
	Partial<Pick<ExtensionContext["sessionManager"], "getSessionId" | "getLeafId" | "hasFullHistory">>;

/**
 * The session manager's count of changes to its tree, kept under this global symbol and not part of the SDK. It grows
 * with every change, including a history that replaces the session's with the leaf at the same entry id. A manager
 * without it (one an in-place update left running) is followed by its leaf alone.
 */
const sessionChangeVersion = Symbol.for("@bastani/atomic/session-manager/change-version@1");

/**
 * Read-only view of the session manager's active branch, kept under this global symbol and not part of the SDK. The
 * returned array grows only by appending entries while the same branch view remains active; any leaf move, reset,
 * index rebuild, or window trim produces a new array reference. A manager without it falls back to `getBranch()`.
 */
const sessionActiveBranch = Symbol.for("@bastani/atomic/session-manager/active-branch@1");

function changeVersionOf(session: TrackedBranchSession): number | undefined {
	const read = (session as unknown as Record<symbol, unknown>)[sessionChangeVersion];
	return typeof read === "function" ? (read as () => number).call(session) : undefined;
}

function activeBranchOf(session: TrackedBranchSession): readonly SessionEntry[] | undefined {
	const read = (session as unknown as Record<symbol, unknown>)[sessionActiveBranch];
	return typeof read === "function" ? (read as () => readonly SessionEntry[]).call(session) : undefined;
}

/** Whether `branch` begins with the very entries of `prefix`, in order. */
function startsWith(branch: readonly SessionEntry[], prefix: readonly SessionEntry[]): boolean {
	if (branch.length < prefix.length) return false;
	for (let index = 0; index < prefix.length; index++) if (branch[index] !== prefix[index]) return false;
	return true;
}

/**
 * Fold a session's active branch incrementally as entries are appended. With full history loaded and neither leaf nor
 * change version moved, reads return the held state without inspecting the branch. When the manager exposes the
 * read-only active branch view and only appends occurred on that view, only the newly appended entries are visited.
 * Anything else (branch move, reset, history replacement, partial-history trim/load, or another session) rebuilds from
 * scratch.
 */
export class IncrementalBranchState<TState> {
	private last:
		| {
				readonly session: TrackedBranchSession;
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

	private readonly create: (sessionId: string | undefined) => TState;
	private readonly apply: (state: TState, entry: SessionEntry, sessionId: string | undefined) => void;

	constructor(
		create: (sessionId: string | undefined) => TState,
		apply: (state: TState, entry: SessionEntry, sessionId: string | undefined) => void,
	) {
		this.create = create;
		this.apply = apply;
	}

	reset(): void {
		this.last = undefined;
	}

	read(session: TrackedBranchSession): TState {
		const sessionId = session.getSessionId?.();
		const fullHistory = session.hasFullHistory?.();
		// A host without a leaf read (one an in-place update left running) reads the branch for every question, as before.
		const leafId = session.getLeafId?.();
		const changeVersion = changeVersionOf(session);
		const last = this.last;
		const same =
			last !== undefined &&
			last.session === session &&
			last.sessionId === sessionId &&
			last.fullHistory === fullHistory;
		// A partly loaded history can load further or be trimmed with the leaf where it was, and a host without a
		// change version cannot prove another history did not replace the branch at the same leaf.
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
					this.apply(last.state, branch[index]!, sessionId);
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
		const state = this.create(sessionId);
		for (let index = 0; index < branch.length; index++) {
			this.apply(state, branch[index]!, sessionId);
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
