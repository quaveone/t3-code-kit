import { timingSafeEqual } from "node:crypto";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { Config } from "./config.ts";
import type { SlackBridge } from "./slack.ts";
import { parseHistoryQuery } from "./slack-history.ts";
import { OutboundError, parseOutbound } from "./slack-outbound.ts";
import type { Store } from "./store.ts";
import { type T3Client, T3NotSignedInError } from "./t3-client.ts";
import { type Tasks, UserError } from "./tasks.ts";

export type RouterDeps = {
	config: Config;
	store: Store;
	t3: Pick<T3Client, "startLogin" | "finishLogin" | "connect">;
	tasks: Tasks;
	slack: SlackBridge | undefined;
};

const RESTART_LOGIN = "Start a new sign-in with POST /v1/t3/login and open the URL it returns.";

/** Constant-time comparison of a bearer header with one token. */
function tokenMatches(header: string, token: string | undefined): boolean {
	if (!token) return false;
	const given = Buffer.from(header.replace(/^Bearer\s+/i, ""));
	const expected = Buffer.from(token);
	return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Who a request is: `full` with BRIDGE_TOKEN (every route), `agent` with BRIDGE_AGENT_TOKEN (only the routes in
 * `AGENT_ROUTES`), or undefined. Both tokens are always compared, so timing does not tell which one was tried.
 */
export function authorize(request: Request, config: Pick<Config, "bridgeToken" | "agentToken">): "full" | "agent" | undefined {
	const header = request.headers.get("authorization") ?? "";
	const full = tokenMatches(header, config.bridgeToken);
	const agent = tokenMatches(header, config.agentToken);
	return full ? "full" : agent ? "agent" : undefined;
}

/** The only routes BRIDGE_AGENT_TOKEN opens: posting to Slack, reading the alert ledger and reading channel history. */
function isAgentRoute(method: string, path: string): boolean {
	if (method === "POST") return path === "/v1/slack/posts";
	return method === "GET" && (path === "/v1/slack/alerts" || path === "/v1/slack/history");
}

async function json<T>(request: Request): Promise<T> {
	const text = await request.text();
	if (text.length > 128 * 1024) throw new UserError("Body too large (max 128 KiB).");
	try {
		return JSON.parse(text) as T;
	} catch {
		throw new UserError("Body must be JSON.");
	}
}

/** The bridge's HTTP handler: routes, auth and error mapping. `main.ts` serves it. */
export function createRouter(deps: RouterDeps): (request: Request) => Promise<Response> {
	const { config, store, t3, tasks, slack } = deps;

	async function route(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		if (path === "/healthz") return Response.json({ ok: true });
		if (path === "/slack/events" && request.method === "POST") {
			return slack ? slack.handle(request) : new Response("Slack is not configured", { status: 404 });
		}
		if (path === "/slack/interactions" && request.method === "POST") {
			return slack ? slack.handleInteraction(request) : new Response("Slack is not configured", { status: 404 });
		}
		if (path === "/oauth/callback") {
			// A denied, expired or reused sign-in is the visitor's problem, not the bridge's: answer 4xx, so a stale
			// tab or a double click does not count as a server error in the 5xx alert.
			const denied = url.searchParams.get("error");
			if (denied) return new Response(`T3 did not approve the sign-in (${denied}). ${RESTART_LOGIN}`, { status: 400 });
			const code = url.searchParams.get("code");
			if (!code) return new Response("Missing code", { status: 400 });
			try {
				await t3.finishLogin(code);
			} catch (error) {
				if (!(error instanceof OAuthError)) throw error;
				console.warn(`sign-in callback refused: ${error.errorCode}: ${error.message}`);
				return new Response(`This sign-in link expired or was already used. ${RESTART_LOGIN}`, { status: 400 });
			}
			return new Response("The bridge is signed in to T3. You can close this tab.");
		}

		if (!path.startsWith("/v1/")) return new Response("Not found", { status: 404 });
		const who = authorize(request, config);
		if (!who || (who === "agent" && !isAgentRoute(request.method, path))) {
			return Response.json({ error: "unauthorized" }, { status: 401 });
		}

		if (path === "/v1/slack/posts" && request.method === "POST") {
			if (!slack) return Response.json({ error: "Slack is not configured." }, { status: 404 });
			const post = parseOutbound(await json<unknown>(request), config.slack?.postChannels ?? new Set());
			return Response.json(await slack.postOutbound(post));
		}
		if (path === "/v1/slack/alerts" && request.method === "GET") {
			if (!slack) return Response.json({ error: "Slack is not configured." }, { status: 404 });
			const raw = url.searchParams.get("sinceHours");
			const sinceHours = raw === null || raw === "" ? 24 : Number(raw);
			if (!Number.isFinite(sinceHours) || sinceHours <= 0 || sinceHours > 24 * 90) {
				throw new UserError("`sinceHours` must be a number of hours from 0 to 2160.");
			}
			const alerts = store.alerts(Date.now() - sinceHours * 60 * 60 * 1000).map((alert) => ({
				fingerprint: alert.fingerprint,
				sample: alert.sample,
				count: alert.count,
				firstSeen: new Date(alert.firstSeen).toISOString(),
				lastSeen: new Date(alert.lastSeen).toISOString(),
				channel: alert.channel,
				threadTs: alert.threadTs,
				permalink: alert.permalink ?? null,
				taskId: alert.taskId ?? null,
			}));
			return Response.json({ alerts });
		}
		if (path === "/v1/slack/history" && request.method === "GET") {
			if (!slack) return Response.json({ error: "Slack is not configured." }, { status: 404 });
			return Response.json(await slack.readHistory(parseHistoryQuery(url.searchParams, config.slack?.readChannels ?? new Set())));
		}
		if (path === "/v1/t3/login" && request.method === "POST") {
			return Response.json({ authorizationUrl: await t3.startLogin() });
		}
		if (path === "/v1/t3/status" && request.method === "GET") {
			const saved = store.get<{ at: string; expiresAt: string | null }>("oauth.tokensSavedAt");
			try {
				await t3.connect();
				return Response.json({ signedIn: true, ...saved });
			} catch (error) {
				if (error instanceof T3NotSignedInError) return Response.json({ signedIn: false, ...saved });
				throw error;
			}
		}
		if (path === "/v1/projects" && request.method === "GET") {
			return Response.json({ projects: await tasks.projects() });
		}
		if (path === "/v1/projects" && request.method === "POST") {
			const body = await json<{ repository?: string; title?: string }>(request);
			if (!body.repository) throw new UserError("`repository` is required.");
			return Response.json(await tasks.addProject(body.repository, body.title), { status: 201 });
		}
		if (path === "/v1/tasks" && request.method === "POST") {
			const body = await json<{ project?: string; message?: string; title?: string; baseRef?: string | null; clientRequestId?: string }>(
				request,
			);
			if (!body.message?.trim()) throw new UserError("`message` is required.");
			const started = await tasks.start({ ...body, message: body.message });
			return Response.json({ taskId: started.taskId, projectId: started.projectId }, { status: 202 });
		}
		const taskMatch = path.match(/^\/v1\/tasks\/([^/]+)(\/messages|\/wait)?$/);
		if (taskMatch) {
			const taskId = decodeURIComponent(taskMatch[1] ?? "");
			if (!taskMatch[2] && request.method === "GET") return Response.json(await tasks.read(taskId));
			if (taskMatch[2] === "/messages" && request.method === "POST") {
				const body = await json<{ message?: string }>(request);
				if (!body.message?.trim()) throw new UserError("`message` is required.");
				return Response.json((await tasks.send(taskId, body.message)).raw, { status: 202 });
			}
			if (taskMatch[2] === "/wait" && request.method === "POST") {
				return Response.json(await tasks.waitForResult(taskId));
			}
		}
		return new Response("Not found", { status: 404 });
	}

	return async (request) => {
		try {
			return await route(request);
		} catch (error) {
			if (error instanceof UserError) return Response.json({ error: error.message }, { status: 400 });
			if (error instanceof OutboundError) return Response.json({ error: error.message }, { status: error.status });
			if (error instanceof T3NotSignedInError) return Response.json({ error: error.message }, { status: 503 });
			console.error("request failed", error);
			return Response.json({ error: "internal error" }, { status: 500 });
		}
	};
}
