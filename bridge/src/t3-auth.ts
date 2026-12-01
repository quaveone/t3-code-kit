import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
	OAuthClientInformationMixed,
	OAuthClientMetadata,
	OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Store } from "./store.ts";

/**
 * OAuth client for T3's /mcp endpoint, persisted in the bridge store.
 * T3 grants are approved once with a pairing code and last 30 days (no refresh grant).
 *
 * The SDK starts an authorization (and saves a new PKCE verifier) whenever T3 answers 401, but only the attempt
 * started by `POST /v1/t3/login` is ever shown to a person. So this, the view ordinary calls use, never writes the
 * verifier, and `forLogin()` is the only view that does: a Slack message during a pending sign-in cannot break it.
 */
export class T3AuthProvider implements OAuthClientProvider {
	pendingAuthorizationUrl: URL | undefined;

	constructor(
		private store: Store,
		private callbackUrl: string,
		private readonly login = false,
	) {}

	/**
	 * The view a sign-in uses, sharing this store. It reports no tokens, so the SDK runs the full authorization even
	 * while older tokens still work, and it never deletes those tokens: they stay in use until the callback saves new ones.
	 */
	forLogin(): T3AuthProvider {
		return new T3AuthProvider(this.store, this.callbackUrl, true);
	}

	get redirectUrl(): string {
		return this.callbackUrl;
	}

	get clientMetadata(): OAuthClientMetadata {
		return {
			client_name: "T3 Bridge (Slack and REST)",
			redirect_uris: [this.callbackUrl],
			grant_types: ["authorization_code"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			scope: "orchestration:read orchestration:operate",
		};
	}

	clientInformation(): OAuthClientInformationMixed | undefined {
		return this.store.get<OAuthClientInformationMixed>("oauth.client");
	}

	saveClientInformation(info: OAuthClientInformationMixed): void {
		this.store.set("oauth.client", info);
	}

	tokens(): OAuthTokens | undefined {
		if (this.login) return undefined;
		return this.store.get<OAuthTokens>("oauth.tokens");
	}

	saveTokens(tokens: OAuthTokens): void {
		this.store.set("oauth.tokens", tokens);
		const expiresAt = tokens.expires_in
			? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
			: null;
		this.store.set("oauth.tokensSavedAt", { at: new Date().toISOString(), expiresAt });
	}

	/** Kept only for a sign-in: the URL of any other attempt is never shown, so it is dropped. */
	redirectToAuthorization(url: URL): void {
		if (this.login) this.pendingAuthorizationUrl = url;
	}

	/** Only a sign-in stores its verifier; another attempt would overwrite the one the person is approving. */
	saveCodeVerifier(verifier: string): void {
		if (this.login) this.store.set("oauth.verifier", verifier);
	}

	codeVerifier(): string {
		const verifier = this.store.get<string>("oauth.verifier");
		if (!verifier) throw new Error("No PKCE verifier saved; start the login again.");
		return verifier;
	}

	/**
	 * Ordinary calls may only drop rejected tokens: the verifier and the registered client belong to a pending sign-in.
	 * A sign-in never drops the tokens (a failed exchange must not sign out a working bridge), only its own client and verifier.
	 */
	invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
		if (!this.login) {
			if (scope === "all" || scope === "tokens") this.store.delete("oauth.tokens");
			return;
		}
		if (scope === "all" || scope === "client") this.store.delete("oauth.client");
		if (scope === "all" || scope === "verifier") this.store.delete("oauth.verifier");
	}
}
