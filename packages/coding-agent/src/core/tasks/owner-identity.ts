/**
 * Each task owner's identity: an empty object, the same through every extension generation's view of the owner, that the
 * owner lets go when it closes. The shipped subagents extension alone is given {@link taskOwnerIdentity}, to key what it
 * keeps for an owner's lifetime in a `WeakMap`; neither the owner's class nor its views carry the identity.
 */
const identities = new WeakMap<object, object>();
/** The owner each extension generation's view acts for. */
const ownersOfViews = new WeakMap<object, object>();

export function openTaskOwnerIdentity(owner: object): void {
	identities.set(owner, Object.freeze({}));
}

export function closeTaskOwnerIdentity(owner: object): void {
	identities.delete(owner);
}

export function bindTaskOwnerView(view: object, owner: object): void {
	ownersOfViews.set(view, owner);
}

/** The owner an extension generation's `view` acts for; undefined for an owner itself. */
export function taskOwnerOfView(view: object): object | undefined {
	return ownersOfViews.get(view);
}

/** The identity of the task owner `host` is, or an extension generation's view of; undefined once the owner closed. */
export function taskOwnerIdentity(host: object): object | undefined {
	return identities.get(ownersOfViews.get(host) ?? host);
}
