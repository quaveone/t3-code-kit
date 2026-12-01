import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { T3AuthProvider } from "./t3-auth.ts";

export class T3NotSignedInError extends Error {
	constructor(readonly authorizationUrl: string | undefined) {
		super("The bridge is not signed in to T3. Call POST /v1/t3/login and open the returned link to approve it.");
	}
}

/** Thin MCP client for T3's public /mcp tools. One connection, reopened on failure. */
export class T3Client {
	private client: Client | undefined;
	/** The transport of the pending sign-in, kept for its discovered metadata until the callback. */
	private loginTransport: StreamableHTTPClientTransport | undefined;

	constructor(
		private mcpUrl: string,
		private auth: T3AuthProvider,
	) {}

	private newTransport(auth: T3AuthProvider = this.auth): StreamableHTTPClientTransport {
		return new StreamableHTTPClientTransport(new URL(this.mcpUrl), { authProvider: auth });
	}

	async connect(): Promise<Client> {
		if (this.client) return this.client;
		const transport = this.newTransport();
		const client = new Client({ name: "t3-bridge", version: "0.1.0" });
		try {
			await client.connect(transport);
		} catch (error) {
			if (error instanceof UnauthorizedError) throw new T3NotSignedInError(undefined);
			throw error;
		}
		this.client = client;
		return client;
	}

	/**
	 * Starts (or restarts) the OAuth flow and returns the URL a person opens to approve. It runs on its own
	 * connection with the login view of the auth provider, so the current tokens and connection keep serving
	 * calls until `finishLogin` stores the new grant. A second call replaces the pending sign-in.
	 */
	async startLogin(): Promise<string> {
		const auth = this.auth.forLogin();
		const transport = this.newTransport(auth);
		const client = new Client({ name: "t3-bridge", version: "0.1.0" });
		try {
			await client.connect(transport);
		} catch (error) {
			if (error instanceof UnauthorizedError && auth.pendingAuthorizationUrl) {
				this.loginTransport = transport;
				return auth.pendingAuthorizationUrl.toString();
			}
			throw error;
		}
		await client.close().catch(() => undefined);
		throw new Error("T3 accepted the connection without a sign-in.");
	}

	/** After a bridge restart there is no transport in memory; the client and verifier are read from the store. */
	async finishLogin(code: string): Promise<void> {
		const transport = this.loginTransport ?? this.newTransport(this.auth.forLogin());
		await transport.finishAuth(code);
		this.loginTransport = undefined;
		await this.close();
		await this.connect();
	}

	async close(): Promise<void> {
		const client = this.client;
		this.client = undefined;
		await client?.close().catch(() => undefined);
	}

	async listTools(): Promise<{ name: string; description?: string; inputSchema: unknown }[]> {
		const client = await this.connect();
		const result = await client.listTools();
		return result.tools;
	}

	/**
	 * Calls a tool and returns its structured content, or parsed JSON text content.
	 * A lost MCP session (for example after T3 restarts) is reopened once.
	 */
	async call(name: string, args: Record<string, unknown>, timeoutMs = 60_000): Promise<unknown> {
		try {
			return await this.callOnce(name, args, timeoutMs);
		} catch (error) {
			if (error instanceof T3NotSignedInError || !isTransportError(error)) throw error;
			await this.close();
			return this.callOnce(name, args, timeoutMs);
		}
	}

	private async callOnce(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
		const client = await this.connect();
		try {
			const result = await client.callTool({ name, arguments: args }, undefined, {
				timeout: timeoutMs,
				resetTimeoutOnProgress: true,
			});
			if (result.isError) throw new Error(`T3 tool ${name} failed: ${textOf(result.content)}`);
			if (result.structuredContent) return result.structuredContent;
			const text = textOf(result.content);
			try {
				return JSON.parse(text);
			} catch {
				return text;
			}
		} catch (error) {
			if (error instanceof UnauthorizedError) {
				await this.close();
				throw new T3NotSignedInError(undefined);
			}
			throw error;
		}
	}
}

function isTransportError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /Streamable HTTP error|fetch failed|ECONNRESET|ECONNREFUSED|socket|Not connected/i.test(message);
}

function textOf(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
		.join("\n");
}
