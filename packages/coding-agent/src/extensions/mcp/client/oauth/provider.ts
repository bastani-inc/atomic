import type { OAuthClientMetadataDocument, OAuthClientProvider } from "./flow.js";
import type {
	AuthorizationServerMetadata,
	OAuthClientInformationMixed,
	OAuthClientMetadata,
	OAuthCredentialBinding,
	OAuthDiscoveryState,
	OAuthTokens,
} from "./types.js";

export interface McpOAuthState {
	serverUrl: string;
	clientInformation?: OAuthClientInformationMixed;
	tokens?: OAuthTokens;
	/** When the access token expires, in milliseconds since the epoch, from `expires_in` at the time it was saved. */
	tokensExpireAt?: number;
	codeVerifier?: string;
	oauthState?: string;
	discovery?: OAuthDiscoveryState;
	/** Where `clientInformation` and `tokens` were issued; they are sent to no other token endpoint. */
	issuedBy?: OAuthCredentialBinding;
	/** Where the authorization request of `codeVerifier` was sent; its code is exchanged only there. */
	authorizationBinding?: OAuthCredentialBinding;
	/** Why the credentials were removed without being sent, kept until the next sign-in. */
	signInReason?: string;
}

export interface McpOAuthStateStore {
	load(): McpOAuthState | undefined | Promise<McpOAuthState | undefined>;
	save(state: McpOAuthState): void | Promise<void>;
}

export interface McpOAuthProviderOptions {
	serverUrl: string | URL;
	redirectUrl: string | URL;
	clientMetadata: Omit<OAuthClientMetadata, "redirect_uris"> & { redirect_uris?: string[] };
	/** See `OAuthClientProvider.clientMetadataDocument`. */
	clientMetadataDocument?: (
		metadata: AuthorizationServerMetadata | undefined,
	) => OAuthClientMetadataDocument | undefined;
	clientId?: string;
	clientSecret?: string;
	store?: McpOAuthStateStore;
	onRedirect(url: URL): void | Promise<void>;
}

export class MemoryOAuthStateStore implements McpOAuthStateStore {
	private value: McpOAuthState | undefined;

	load(): McpOAuthState | undefined {
		return this.value === undefined ? undefined : structuredClone(this.value);
	}

	save(state: McpOAuthState): void {
		this.value = structuredClone(state);
	}
}

/** Default stateful provider for one exact MCP server URL. Applications inject durable storage if needed. */
export class McpOAuthProvider implements OAuthClientProvider {
	readonly redirectUrl: string;
	readonly clientMetadata: OAuthClientMetadata;
	readonly clientMetadataDocument?: (
		metadata: AuthorizationServerMetadata | undefined,
	) => OAuthClientMetadataDocument | undefined;
	private serverUrl: string;
	private configuredClient: OAuthClientInformationMixed | undefined;
	private store: McpOAuthStateStore;
	private onRedirect: (url: URL) => void | Promise<void>;
	private writes: Promise<void> = Promise.resolve();

	constructor(options: McpOAuthProviderOptions) {
		this.serverUrl = String(new URL(options.serverUrl));
		this.redirectUrl = String(options.redirectUrl);
		this.clientMetadata = {
			...options.clientMetadata,
			redirect_uris: options.clientMetadata.redirect_uris ?? [this.redirectUrl],
			grant_types: options.clientMetadata.grant_types ?? ["authorization_code", "refresh_token"],
			response_types: options.clientMetadata.response_types ?? ["code"],
			token_endpoint_auth_method:
				options.clientMetadata.token_endpoint_auth_method ?? (options.clientSecret ? "client_secret_post" : "none"),
		};
		this.clientMetadataDocument = options.clientMetadataDocument;
		this.configuredClient = options.clientId
			? { client_id: options.clientId, ...(options.clientSecret ? { client_secret: options.clientSecret } : {}) }
			: undefined;
		this.store = options.store ?? new MemoryOAuthStateStore();
		this.onRedirect = options.onRedirect;
	}

	async state(): Promise<string> {
		const existing = (await this.load()).oauthState;
		if (existing) return existing;
		const state = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
		await this.update((value) => ({ ...value, oauthState: state }));
		return state;
	}

	async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
		return this.configuredClient ?? (await this.load()).clientInformation;
	}

	async saveClientInformation(
		information: OAuthClientInformationMixed,
		binding?: OAuthCredentialBinding,
	): Promise<void> {
		if (this.configuredClient) return;
		await this.update((value) => ({
			...value,
			clientInformation: information,
			...(binding ? { issuedBy: binding } : {}),
		}));
	}

	async tokens(): Promise<OAuthTokens | undefined> {
		return (await this.load()).tokens;
	}

	async saveTokens(tokens: OAuthTokens, binding?: OAuthCredentialBinding): Promise<void> {
		const expiresAt = tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000;
		await this.update((value) => {
			const next: McpOAuthState = { ...value, tokens, ...(binding ? { issuedBy: binding } : {}) };
			if (expiresAt === undefined) delete next.tokensExpireAt;
			else next.tokensExpireAt = expiresAt;
			return next;
		});
	}

	async redirectToAuthorization(url: URL): Promise<void> {
		await this.onRedirect(url);
	}

	async saveCodeVerifier(verifier: string, binding?: OAuthCredentialBinding): Promise<void> {
		await this.update((value) => {
			const next: McpOAuthState = { ...value, codeVerifier: verifier };
			if (binding) next.authorizationBinding = binding;
			else delete next.authorizationBinding;
			return next;
		});
	}

	async authorizationBinding(): Promise<OAuthCredentialBinding | undefined> {
		return (await this.load()).authorizationBinding;
	}

	async codeVerifier(): Promise<string> {
		const verifier = (await this.load()).codeVerifier;
		if (!verifier) throw new Error("No OAuth PKCE code verifier is stored");
		return verifier;
	}

	async invalidateCredentials(kind: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
		await this.update((value) => {
			const next = { ...value };
			if (kind === "all" || kind === "client") delete next.clientInformation;
			if (kind === "all" || kind === "tokens") {
				delete next.tokens;
				delete next.tokensExpireAt;
			}
			if (kind === "all" || kind === "verifier") {
				delete next.codeVerifier;
				delete next.authorizationBinding;
			}
			if (kind === "all" || kind === "discovery") delete next.discovery;
			if (kind === "all") delete next.oauthState;
			if (!next.clientInformation && !next.tokens) delete next.issuedBy;
			return next;
		});
	}

	async credentialBinding(): Promise<OAuthCredentialBinding | undefined> {
		return (await this.load()).issuedBy;
	}

	async saveDiscoveryState(discovery: OAuthDiscoveryState): Promise<void> {
		await this.update((value) => ({ ...value, discovery }));
	}

	async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
		return (await this.load()).discovery;
	}

	private async load(): Promise<McpOAuthState> {
		await this.writes;
		return this.own(await this.store.load());
	}

	private async update(update: (state: McpOAuthState) => McpOAuthState): Promise<void> {
		this.writes = this.writes.then(async () => {
			await this.store.save(update(this.own(await this.store.load())));
		});
		await this.writes;
	}

	/** Stored state for another server URL is ignored so credentials never leak across servers. */
	private own(state: McpOAuthState | undefined): McpOAuthState {
		return state?.serverUrl === this.serverUrl ? state : { serverUrl: this.serverUrl };
	}
}
