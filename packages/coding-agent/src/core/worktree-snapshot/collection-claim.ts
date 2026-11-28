/** A paused automatic collector must stop once another process takes over its lease. */
export class SnapshotCollectionClaimLost extends Error {
	constructor() {
		super("Another process took over snapshot collection");
		this.name = "SnapshotCollectionClaimLost";
	}
}
