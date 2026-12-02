/**
 * When a resume may skip comparing a checkout with its snapshot, and when it may record that a comparison found them
 * equal. Pure: what the checkout and Git show is gathered by `verified-checkouts.ts` and passed in.
 */

/** The version of the record's contents and of how its parts are observed. */
export const CHECKOUT_VERIFICATION_VERSION = 2;

/**
 * A file's `lstat`, or the `stat` of what a link to it leads to, or its absence. Times are in whole milliseconds and in
 * nanoseconds, as decimal text.
 */
export interface FileStamp {
	readonly path: string;
	readonly present: boolean;
	readonly dev: string;
	readonly ino: string;
	readonly mode: string;
	readonly size: string;
	readonly mtimeNs: string;
	readonly ctimeNs: string;
	readonly mtimeMs: number;
	readonly ctimeMs: number;
}

/** What decides a comparison besides the working files: settings, Git configuration and files outside the tree. */
export interface CheckoutSurroundings {
	/** Hash of the snapshot settings the comparison uses, and of the release that compares. */
	readonly settings: string;
	/** Hash of every Git configuration value and where it comes from, Git's version and its environment. */
	readonly config: string;
	/** `device:inode:birth time` of the checkout's directory and of its Git directory. */
	readonly identities: readonly string[];
	/**
	 * The files outside the working tree that decide what is ignored, filtered or pending: each as itself, then as what
	 * it leads to when it is a link.
	 */
	readonly files: readonly FileStamp[];
	/** The files staged in the user's index although ignored, in order, as each is in the working tree. */
	readonly stagedIgnored: readonly FileStamp[];
	/** The attribute files in the working tree that the user's index lacks and an ignore rule covers, in order. */
	readonly ignoredAttributes: readonly FileStamp[];
}

/** What a resume sees of a checkout against a recorded index. */
export interface CheckoutObservation {
	readonly surroundings: CheckoutSurroundings;
	/** Hash of the recorded index file, read before Git reads it. */
	readonly indexSha256: string;
	/** HEAD's commit. */
	readonly head: string;
	/** Whether the repository holds the snapshot's tree. */
	readonly treePresent: boolean;
	/** Whether any file differs from the recorded index, or is unmerged. */
	readonly worktreeChanged: boolean;
	/** Each file the recorded index does not hold and no ignore rule covers, in order, with its `lstat` now. */
	readonly untracked: readonly FileStamp[];
}

/** A comparison that found a checkout equal to a snapshot, kept for later resumes. */
export interface CheckoutVerification {
	readonly version: number;
	readonly snapshotId: string;
	readonly tree: string;
	readonly head: string;
	readonly surroundings: CheckoutSurroundings;
	readonly indexSha256: string;
	/** Git reads again every file of the recorded index changed at this time or later. */
	readonly cutoffMs: number;
	/** The files the comparison left out of the tree that no ignore rule covers, as it saw each when it did. */
	readonly omitted: readonly FileStamp[];
}

/** The snapshot a resume compares a checkout with. */
export interface SnapshotIdentity {
	readonly id: string;
	readonly tree: string;
	readonly head: string;
}

/** What a comparison that found the checkout equal leaves to decide whether it may be recorded. */
export interface VerificationCertificate {
	/** The checkout's HEAD and tree equal the snapshot's. */
	readonly exact: boolean;
	/** The comparison is part of a restore. */
	readonly fromRestore: boolean;
	/** The checkout is a partial restore that lacks part of its snapshot. */
	readonly partial: boolean;
	/** The index holds an entry Git does not compare: assume-unchanged, skip-worktree, or a submodule. */
	readonly uncompared: boolean;
	/** The checkout's surroundings before the comparison read the checkout. */
	readonly before: CheckoutSurroundings;
	/** The same, observed once more after the comparison, against the index it wrote. */
	readonly after: CheckoutObservation;
	/** The record the comparison would leave. */
	readonly record: CheckoutVerification;
	readonly snapshot: SnapshotIdentity;
}

export function sameStamp(left: FileStamp, right: FileStamp): boolean {
	return (
		left.path === right.path &&
		left.present === right.present &&
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.mode === right.mode &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs &&
		left.mtimeMs === right.mtimeMs &&
		left.ctimeMs === right.ctimeMs
	);
}

export function sameStamps(left: readonly FileStamp[], right: readonly FileStamp[]): boolean {
	if (left.length !== right.length) return false;
	let same = true;
	for (let index = 0; index < left.length; index++) {
		same = same && sameStamp(left[index]!, right[index]!);
	}
	return same;
}

export function sameTexts(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;
	let same = true;
	for (let index = 0; index < left.length; index++) {
		same = same && left[index] === right[index];
	}
	return same;
}

/** Whether every present file changed before `cutoffMs`: one changed at that time could change again unseen. */
export function changedBefore(stamps: readonly FileStamp[], cutoffMs: number): boolean {
	let before = true;
	for (let index = 0; index < stamps.length; index++) {
		const stamp = stamps[index]!;
		before = before && !(stamp.present && (stamp.mtimeMs >= cutoffMs || stamp.ctimeMs >= cutoffMs));
	}
	return before;
}

export function sameSurroundings(left: CheckoutSurroundings, right: CheckoutSurroundings): boolean {
	return (
		left.settings === right.settings &&
		left.config === right.config &&
		sameTexts(left.identities, right.identities) &&
		sameStamps(left.files, right.files) &&
		sameStamps(left.stagedIgnored, right.stagedIgnored) &&
		sameStamps(left.ignoredAttributes, right.ignoredAttributes)
	);
}

/**
 * Whether `record` proves the checkout equal to `snapshot` as `observed`: it was recorded for that snapshot by this
 * version, under the same settings, configuration and files outside the working tree, the recorded index is intact,
 * HEAD is the snapshot's, the repository holds the snapshot's tree, no file differs from that index, and the files it
 * leaves out are exactly those it left out, each unchanged.
 */
export function verificationHolds(
	record: CheckoutVerification,
	snapshot: SnapshotIdentity,
	observed: CheckoutObservation,
): boolean {
	return (
		record.version === CHECKOUT_VERIFICATION_VERSION &&
		record.snapshotId === snapshot.id &&
		record.tree === snapshot.tree &&
		record.head === snapshot.head &&
		observed.head === record.head &&
		observed.treePresent &&
		!observed.worktreeChanged &&
		record.indexSha256 === observed.indexSha256 &&
		sameSurroundings(record.surroundings, observed.surroundings) &&
		sameStamps(record.omitted, observed.untracked)
	);
}

/**
 * Whether a comparison may be recorded: it found the checkout exactly equal outside any restore, the checkout is no
 * partial restore and its index compares every entry, nothing around the working tree changed between before and
 * after the comparison, the record holds against what is seen after it, and no file it relies on by its times changed
 * so late that a later change could keep them.
 */
export function mayRecordVerification(certificate: VerificationCertificate): boolean {
	const record = certificate.record;
	return (
		certificate.exact &&
		!certificate.fromRestore &&
		!certificate.partial &&
		!certificate.uncompared &&
		sameSurroundings(certificate.before, certificate.after.surroundings) &&
		verificationHolds(record, certificate.snapshot, certificate.after) &&
		changedBefore(record.surroundings.files, record.cutoffMs) &&
		changedBefore(record.surroundings.stagedIgnored, record.cutoffMs) &&
		changedBefore(record.surroundings.ignoredAttributes, record.cutoffMs) &&
		changedBefore(record.omitted, record.cutoffMs)
	);
}
