// The Copilot quota API accepts the GitHub login grant, not the exchanged model token.
// This capability stays internal; neither the SDK report nor RPC can return the grant.
export const readSubscriptionCredential = Symbol("readSubscriptionCredential");
