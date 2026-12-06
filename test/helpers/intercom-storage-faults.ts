import { StorageTransientError } from "../../packages/coding-agent/src/core/storage/errors.js";
import type { IntercomBrokerStateStore } from "../../packages/intercom/broker/multinode-state-store.js";

const SHARED_STORAGE = { adapter: "postgres", location: "postgres://db.example:5432/atomic" };

/** Which storage call fails, counting only calls made while `armed`, and whether it fails before or after its effect. */
export interface StorageFaultPlan {
	armed: boolean;
	calls: number;
	readonly failAt: number;
	readonly afterEffect: boolean;
}

/** The connection to the shared database breaks: whether the call took effect is unknown to its caller. */
function connectionLost(): StorageTransientError {
	return new StorageTransientError(SHARED_STORAGE, { code: "connection-lost", outcome: "unknown", attempts: 1 });
}

/**
 * `state` with the `plan.failAt`th call made while `plan.armed`, to any of its stores, failing as a lost connection:
 * before the call reaches the database, or once it has taken effect.
 */
export function failingStorageCall(state: IntercomBrokerStateStore, plan: StorageFaultPlan): IntercomBrokerStateStore {
	const wrap = <Store extends object>(store: Store): Store =>
		new Proxy(store, {
			get(target, key, receiver) {
				const value: unknown = Reflect.get(target, key, receiver);
				if (typeof value !== "function") return value;
				return (...args: unknown[]): unknown => {
					if (!plan.armed || ++plan.calls !== plan.failAt) return value.apply(target, args);
					if (!plan.afterEffect) return Promise.reject(connectionLost());
					return Promise.resolve(value.apply(target, args)).then(() => {
						throw connectionLost();
					});
				};
			},
		});
	return {
		...state,
		leases: wrap(state.leases),
		outbox: wrap(state.outbox),
		heldSends: wrap(state.heldSends),
		reservations: wrap(state.reservations),
		pendingAsks: wrap(state.pendingAsks),
		releasedAsks: wrap(state.releasedAsks),
		sentMessages: wrap(state.sentMessages),
		knownSessions: wrap(state.knownSessions),
	};
}
