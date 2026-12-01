import { afterAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { Store } from "./store.ts";
import { T3AuthProvider } from "./t3-auth.ts";
import { T3Client, T3NotSignedInError } from "./t3-client.ts";

/**
 * Just enough of T3's MCP OAuth for the SDK: protected-resource and authorization-server metadata, dynamic client
 * registration, a token endpoint that checks the PKCE verifier against the challenge of the approved code, and an
 * /mcp endpoint that answers 401 without a valid bearer and initialize, tools/list and tools/call with one.
 */
function fakeT3() {
	const codes = new Map<string, string>();
	const validTokens = new Set<string>();
	const seen = { unauthorized: 0, toolCalls: 0 };
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const origin = url.origin;
			const path = url.pathname;
			if (path.startsWith("/.well-known/oauth-protected-resource")) {
				return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
			}
			if (path.startsWith("/.well-known/oauth-authorization-server")) {
				return Response.json({
					issuer: origin,
					authorization_endpoint: `${origin}/authorize`,
					token_endpoint: `${origin}/token`,
					registration_endpoint: `${origin}/register`,
					response_types_supported: ["code"],
					grant_types_supported: ["authorization_code"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["none"],
				});
			}
			if (path === "/register" && request.method === "POST") {
				const metadata = (await request.json()) as Record<string, unknown>;
				return Response.json({ ...metadata, client_id: randomUUID() }, { status: 201 });
			}
			if (path === "/token" && request.method === "POST") {
				const form = new URLSearchParams(await request.text());
				const challenge = codes.get(form.get("code") ?? "");
				const verifier = form.get("code_verifier") ?? "";
				if (!challenge || createHash("sha256").update(verifier).digest("base64url") !== challenge) {
					return Response.json({ error: "invalid_grant", error_description: "PKCE verification failed" }, { status: 400 });
				}
				codes.delete(form.get("code") ?? "");
				const accessToken = randomUUID();
				validTokens.add(accessToken);
				return Response.json({ access_token: accessToken, token_type: "Bearer", expires_in: 3600 });
			}
			if (path === "/mcp") {
				const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "");
				if (!bearer || !validTokens.has(bearer)) {
					seen.unauthorized++;
					return new Response("unauthorized", {
						status: 401,
						headers: { "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` },
					});
				}
				if (request.method !== "POST") return new Response(null, { status: 405 });
				const message = (await request.json()) as { id?: number; method: string; params?: { protocolVersion?: string } };
				if (message.id === undefined) return new Response(null, { status: 202 });
				const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
				if (message.method === "initialize") {
					return reply({
						protocolVersion: message.params?.protocolVersion,
						capabilities: { tools: {} },
						serverInfo: { name: "fake-t3", version: "0" },
					});
				}
				if (message.method === "tools/list") return reply({ tools: [] });
				if (message.method === "tools/call") {
					seen.toolCalls++;
					return reply({ content: [{ type: "text", text: '{"ok":true}' }] });
				}
				return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no such method" } });
			}
			return new Response("Not found", { status: 404 });
		},
	});
	return {
		server,
		mcpUrl: `${server.url.origin}/mcp`,
		seen,
		/** What the T3 page does when a person approves: a code bound to the URL's PKCE challenge. */
		approve(authorizationUrl: string): string {
			const challenge = new URL(authorizationUrl).searchParams.get("code_challenge");
			if (!challenge) throw new Error("authorization URL has no code_challenge");
			const code = randomUUID();
			codes.set(code, challenge);
			return code;
		},
		revokeAll: () => validTokens.clear(),
	};
}

const t3 = fakeT3();
afterAll(() => t3.server.stop(true));

function bridge(store = new Store(":memory:")) {
	const auth = new T3AuthProvider(store, "http://bridge.test/oauth/callback");
	return { store, client: new T3Client(t3.mcpUrl, auth) };
}

describe("T3Client sign-in", () => {
	test("a call between POST /v1/t3/login and the callback does not break the callback", async () => {
		const { client } = bridge();
		const authorizationUrl = await client.startLogin();
		const before = t3.seen.unauthorized;

		// The call reaches T3 and the SDK runs an authorization attempt of its own, which used to replace the verifier.
		await expect(client.call("t3_project_list", {})).rejects.toBeInstanceOf(T3NotSignedInError);
		// GET /v1/t3/status connects too.
		await expect(client.connect()).rejects.toBeInstanceOf(T3NotSignedInError);
		expect(t3.seen.unauthorized).toBeGreaterThan(before);

		await client.finishLogin(t3.approve(authorizationUrl));
		expect(await client.call("t3_project_list", {})).toEqual({ ok: true });
	});

	test("with rejected tokens stored, a pending login survives calls and a bridge restart", async () => {
		const store = new Store(":memory:");
		const first = bridge(store).client;
		await first.finishLogin(t3.approve(await first.startLogin()));
		t3.revokeAll();

		const authorizationUrl = await first.startLogin();
		// The bearer is rejected, so the SDK goes through auth() with tokens present: the stale-token path.
		await expect(first.call("t3_project_list", {})).rejects.toBeInstanceOf(T3NotSignedInError);
		// A restarted bridge has no login transport in memory; client and verifier come from the store.
		const restarted = bridge(store).client;
		await expect(restarted.call("t3_project_list", {})).rejects.toBeInstanceOf(T3NotSignedInError);
		await restarted.finishLogin(t3.approve(authorizationUrl));
		expect(await restarted.call("t3_project_list", {})).toEqual({ ok: true });
	});

	test("starting a login keeps valid tokens working until the new grant replaces them", async () => {
		const store = new Store(":memory:");
		const { client } = bridge(store);
		await client.finishLogin(t3.approve(await client.startLogin()));
		const oldToken = store.get<{ access_token: string }>("oauth.tokens")?.access_token;

		const authorizationUrl = await client.startLogin();
		expect(store.get<{ access_token: string }>("oauth.tokens")?.access_token).toBe(oldToken);
		expect(await client.call("t3_project_list", {})).toEqual({ ok: true });
		// A fresh connection (another process on the same store) also uses the old tokens.
		expect(await bridge(store).client.call("t3_project_list", {})).toEqual({ ok: true });

		await client.finishLogin(t3.approve(authorizationUrl));
		expect(store.get<{ access_token: string }>("oauth.tokens")?.access_token).not.toBe(oldToken);
		expect(await client.call("t3_project_list", {})).toEqual({ ok: true });
	});

	test("a second login replaces the first", async () => {
		const { client } = bridge();
		const first = await client.startLogin();
		const second = await client.startLogin();
		await expect(client.finishLogin(t3.approve(first))).rejects.toThrow();
		await client.finishLogin(t3.approve(second));
		expect(await client.call("t3_project_list", {})).toEqual({ ok: true });
	});
});
