/**
 * Test fakes shared by the outbound, question, alert and App Home flow tests: a fake Slack Web API (a local
 * Bun.serve routed by method, reached through SLACK_API_URL like production) and a fake T3 task layer.
 */

import { createHmac } from "node:crypto";
import type { SlackConfig } from "./config.ts";
import { SlackBridge } from "./slack.ts";
import type { PendingQuestion } from "./store.ts";
import { Store } from "./store.ts";
import type { T3Attachment, Tasks, ThreadSummary, WaitResult } from "./tasks.ts";

export type FakePost = { channel: string; thread_ts?: string; text: string; ts: string; blocks?: unknown[] };
export type FakeCall = { method: string; body: Record<string, unknown> };

/** Starts a fake Slack Web API. Every call is recorded; `chat.postMessage` assigns increasing ts values. */
export function fakeSlack() {
	const calls: FakeCall[] = [];
	const posts: FakePost[] = [];
	/** Methods that fail with the given error (for example `{"reactions.add": "missing_scope"}`). */
	const failures = new Map<string, string>();
	/** What `conversations.history` returns per channel, newest first as Slack gives it. */
	const history = new Map<string, Record<string, unknown>[]>();
	let nextTs = 0;
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const method = new URL(request.url).pathname.slice(1);
			const body = (
				request.headers.get("content-type")?.startsWith("application/json")
					? await request.json()
					: Object.fromEntries(new URLSearchParams(await request.text()))
			) as Record<string, unknown>;
			calls.push({ method, body });
			const failure = failures.get(method);
			if (failure) return Response.json({ ok: false, error: failure });
			switch (method) {
				case "auth.test":
					return Response.json({ ok: true, user_id: "UBOT", bot_id: "BME", url: "https://acme.slack.com/" });
				case "chat.postMessage": {
					const ts = `500.${String(++nextTs).padStart(4, "0")}`;
					posts.push({
						channel: body.channel as string,
						thread_ts: body.thread_ts as string | undefined,
						text: body.text as string,
						ts,
						...(body.blocks ? { blocks: body.blocks as unknown[] } : {}),
					});
					return Response.json({ ok: true, ts, channel: body.channel });
				}
				case "chat.getPermalink":
					return Response.json({ ok: true, permalink: `https://acme.slack.com/archives/${body.channel}/p${String(body.message_ts).replace(".", "")}` });
				case "users.info":
					return Response.json({ ok: true, user: { id: body.user, profile: { display_name: `name-${body.user}` } } });
				case "conversations.replies":
					return Response.json({ ok: true, messages: [], has_more: false });
				case "conversations.history": {
					// Like Slack: `oldest` and `latest` are exclusive, a page has `limit` messages, the cursor is opaque.
					const inWindow = (history.get(body.channel as string) ?? []).filter(
						(message) =>
							(!body.oldest || Number(message.ts) > Number(body.oldest)) && (!body.latest || Number(message.ts) < Number(body.latest)),
					);
					if (body.cursor && !/^page:\d+$/.test(body.cursor as string)) return Response.json({ ok: false, error: "invalid_cursor" });
					const start = body.cursor ? Number(String(body.cursor).slice(5)) : 0;
					const end = start + Number(body.limit ?? 100);
					const more = end < inWindow.length;
					return Response.json({
						ok: true,
						messages: inWindow.slice(start, end),
						has_more: more,
						...(more ? { response_metadata: { next_cursor: `page:${end}` } } : {}),
					});
				}
			}
			return Response.json({ ok: true });
		},
	});
	return {
		server,
		calls,
		posts,
		failures,
		history,
		url: `http://127.0.0.1:${server.port}`,
		/** Calls of one Web API method. */
		called: (method: string) => calls.filter((call) => call.method === method).map((call) => call.body),
		postsIn: (channel: string) => posts.filter((post) => post.channel === channel),
	};
}

export type FakeSlack = ReturnType<typeof fakeSlack>;

/**
 * A fake task layer. Each start/send makes a new run; a run's wait returns `results.get(runId)` (default completed
 * with `answer <run>`). Pending questions come from `pending`, keyed by T3 thread id.
 */
export function fakeTasks() {
	const calls: string[] = [];
	const prompts: string[] = [];
	let runs = 0;
	let threadCount = 0;
	const state = {
		calls,
		prompts,
		/** Results by run id. */
		results: new Map<string, Partial<WaitResult>>(),
		/** Pending requests by T3 thread id: request id → questions. */
		pending: new Map<string, Map<string, PendingQuestion[]>>(),
		responses: [] as { taskId: string; requestId: string; answers: Record<string, unknown> }[],
		/** When set, `respondPendingRequest` throws this. */
		respondError: undefined as Error | undefined,
		threads: new Map<string, ThreadSummary>(),
		/** The newest run of each T3 thread: what a wait without a run id follows, as in T3. */
		latestRun: new Map<string, string>(),
		listError: undefined as Error | undefined,
		startError: undefined as Error | undefined,
	};
	const tasks = {
		async start(request: { project?: string; message: string; title?: string; attachments?: T3Attachment[] }) {
			if (state.startError) throw state.startError;
			const taskId = `thr:${++threadCount}`;
			calls.push(`start:${request.project ?? "default"}:${taskId}`);
			prompts.push(request.message);
			state.threads.set(taskId, { threadId: taskId, title: request.title ?? "T", status: "running", link: `https://t3.example/threads/env/${encodeURIComponent(taskId)}` });
			const runId = `run-${++runs}`;
			state.latestRun.set(taskId, runId);
			return { taskId, projectId: "p1", title: request.title ?? "T", link: state.threads.get(taskId)?.link, runId, raw: {} };
		},
		async send(taskId: string, message: string) {
			calls.push(`send:${taskId}`);
			prompts.push(message);
			const runId = `run-${++runs}`;
			state.latestRun.set(taskId, runId);
			return { runId, delivery: "started", raw: {} };
		},
		async sendAttachments(taskId: string, message: string) {
			calls.push(`send:${taskId}`);
			prompts.push(message);
			const runId = `run-${++runs}`;
			state.latestRun.set(taskId, runId);
			return { runId, raw: {} };
		},
		async thread(taskId: string) {
			calls.push(`thread:${taskId}`);
			const thread = state.threads.get(taskId);
			if (!thread) throw new Error("unknown thread");
			return thread;
		},
		async listThreads() {
			calls.push("list");
			if (state.listError) throw state.listError;
			return [...state.threads.values()];
		},
		async interrupt() {
			return { status: "no_active_run" };
		},
		async waitForResult(taskId: string, options: { runId?: string } = {}): Promise<WaitResult> {
			calls.push(`wait:${taskId}:${options.runId ?? ""}`);
			const runId = options.runId ?? state.latestRun.get(taskId);
			return {
				status: "completed",
				reply: `answer ${runId}`,
				itemId: `item-${runId}`,
				runId,
				link: state.threads.get(taskId)?.link,
				timedOut: false,
				...state.results.get(runId ?? ""),
			};
		},
		async pendingRequests(taskId: string) {
			calls.push(`pending:list:${taskId}`);
			return [...(state.pending.get(taskId)?.keys() ?? [])];
		},
		async readPendingRequest(taskId: string, requestId: string) {
			calls.push(`pending:read:${taskId}:${requestId}`);
			return state.pending.get(taskId)?.get(requestId) ?? [];
		},
		async respondPendingRequest(taskId: string, requestId: string, answers: Record<string, unknown>) {
			calls.push(`pending:respond:${taskId}:${requestId}`);
			if (state.respondError) throw state.respondError;
			state.responses.push({ taskId, requestId, answers });
			state.pending.get(taskId)?.delete(requestId);
			// Like T3, an answered question lets the run go on: a run still `waiting` completes with a new answer.
			const runId = state.latestRun.get(taskId) ?? "";
			if (state.results.get(runId)?.status === "waiting") {
				state.results.set(runId, { status: "completed", reply: `answered ${requestId}`, itemId: `item-answered-${requestId}` });
			}
		},
	};
	return { state, tasks: tasks as unknown as Tasks };
}

export const SIGNING_SECRET = "signing-secret";

export function makeBridge(slack: FakeSlack, config: Partial<SlackConfig> = {}, store = new Store(":memory:")) {
	const fake = fakeTasks();
	const slackConfig: SlackConfig = {
		apiUrl: slack.url,
		botToken: "xoxb-test",
		signingSecret: SIGNING_SECRET,
		allowedUsers: new Set(["U1"]),
		allowedBots: new Set(["BHOOK"]),
		threadMode: "all",
		contextMessages: 30,
		channelProjects: new Map(),
		postChannels: new Set(),
		readChannels: new Set(),
		watchChannels: new Map(),
		alertPrompt: "Find the cause and open a fix PR, or say what you need.",
		alertDedupeHours: 24,
		...config,
	};
	const bridge = new SlackBridge(slackConfig, store, fake.tasks, {
		waitTimeoutMs: 60_000,
		retryDelayMs: 1,
		maxFailures: 2,
		answerPollMs: 5,
		answerPollMaxMs: 1_000,
	});
	return { bridge, store, config: slackConfig, ...fake };
}

function sign(body: string): Record<string, string> {
	const ts = String(Math.floor(Date.now() / 1000));
	return {
		"x-slack-request-timestamp": ts,
		"x-slack-signature": `v0=${createHmac("sha256", SIGNING_SECRET).update(`v0:${ts}:${body}`).digest("hex")}`,
	};
}

let eventCounter = 0;
/** Delivers one signed event with a fresh event id. */
export function deliver(bridge: SlackBridge, event: Record<string, unknown>): Promise<Response> {
	const body = JSON.stringify({ type: "event_callback", event_id: `EvC${++eventCounter}`, event });
	return bridge.handle(new Request("http://bridge/slack/events", { method: "POST", body, headers: sign(body) }));
}

/** A signed interaction request, form-encoded as Slack sends it. */
export function interactionRequest(payload: unknown, secret = SIGNING_SECRET): Request {
	const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
	const headers = secret === SIGNING_SECRET ? sign(body) : { "x-slack-request-timestamp": String(Math.floor(Date.now() / 1000)), "x-slack-signature": "v0=bad" };
	return new Request("http://bridge/slack/interactions", {
		method: "POST",
		body,
		headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
	});
}

/** Lets background handlers run, then waits for every answer wait to end. */
export async function settle(bridge: SlackBridge): Promise<void> {
	await Bun.sleep(30);
	await bridge.waiter.idle();
	await Bun.sleep(20);
	await bridge.waiter.idle();
}

export async function until(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !predicate(); i++) await Bun.sleep(5);
}
