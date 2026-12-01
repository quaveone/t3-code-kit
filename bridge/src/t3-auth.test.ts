import { describe, expect, test } from "bun:test";
import { Store } from "./store.ts";
import { T3AuthProvider } from "./t3-auth.ts";

const callback = "http://bridge.test/oauth/callback";
const tokens = { access_token: "old", token_type: "Bearer", expires_in: 3600 };
const client = { client_id: "client-1", redirect_uris: [callback] };

function setup() {
	const store = new Store(":memory:");
	const auth = new T3AuthProvider(store, callback);
	return { store, auth, login: auth.forLogin() };
}

describe("T3AuthProvider", () => {
	test("only the login view stores a verifier; both read it", () => {
		const { store, auth, login } = setup();
		login.saveCodeVerifier("from-login");
		auth.saveCodeVerifier("from-an-ordinary-call");
		expect(store.get<string>("oauth.verifier")).toBe("from-login");
		expect(auth.codeVerifier()).toBe("from-login");
		expect(login.codeVerifier()).toBe("from-login");
		// A newer login replaces the pending one.
		auth.forLogin().saveCodeVerifier("newer-login");
		expect(login.codeVerifier()).toBe("newer-login");
	});

	test("only the login view keeps the authorization URL", () => {
		const { auth, login } = setup();
		auth.redirectToAuthorization(new URL("http://t3.test/authorize?ordinary"));
		login.redirectToAuthorization(new URL("http://t3.test/authorize?login"));
		expect(auth.pendingAuthorizationUrl).toBeUndefined();
		expect(login.pendingAuthorizationUrl?.search).toBe("?login");
	});

	test("the login view reports no tokens but shares the store, so its new tokens replace the old ones", () => {
		const { store, auth, login } = setup();
		auth.saveTokens(tokens);
		expect(auth.tokens()?.access_token).toBe("old");
		expect(login.tokens()).toBeUndefined();
		login.saveTokens({ ...tokens, access_token: "new" });
		expect(auth.tokens()?.access_token).toBe("new");
		expect(store.get<{ expiresAt: string | null }>("oauth.tokensSavedAt")?.expiresAt).toBeString();
	});

	test("an ordinary call drops rejected tokens but keeps the pending login's client and verifier", () => {
		const { store, auth, login } = setup();
		auth.saveTokens(tokens);
		login.saveClientInformation(client);
		login.saveCodeVerifier("pending");
		for (const scope of ["all", "client", "verifier", "discovery"] as const) auth.invalidateCredentials(scope);
		expect(store.get("oauth.tokens")).toBeUndefined();
		expect(auth.clientInformation()?.client_id).toBe("client-1");
		expect(auth.codeVerifier()).toBe("pending");
	});

	test("a login never drops the working tokens; it may drop its own client and verifier", () => {
		const { auth, login } = setup();
		auth.saveTokens(tokens);
		login.saveClientInformation(client);
		login.saveCodeVerifier("pending");
		login.invalidateCredentials("tokens");
		expect(auth.tokens()?.access_token).toBe("old");
		login.invalidateCredentials("all");
		expect(auth.tokens()?.access_token).toBe("old");
		expect(auth.clientInformation()).toBeUndefined();
		expect(() => auth.codeVerifier()).toThrow("No PKCE verifier saved");
	});
});
