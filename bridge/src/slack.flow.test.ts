import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { SlackConfig } from "./config.ts";
import { SlackBridge } from "./slack.ts";
import { Store } from "./store.ts";
import type { Tasks, WaitResult } from "./tasks.ts";

// End-to-end Slack flow against a fake Slack Web API and a fake T3 task layer.
type Post = { channel: string; thread_ts?: string; text: string; ts: string };
type Reaction = { op: "add" | "remove"; channel: string; timestamp: string; name: string };
const posts: Post[] = [];
const reactions: Reaction[] = [];
/** When set, reactions.add and reactions.remove fail with this error (for example `missing_scope`). */
let reactionError: string | undefined;
/** When true, auth.test fails, so the bridge does not know its own user id. */
let authFails = false;
let nextTs = 0;
const slackApi = Bun.serve({
	port: 0,
	async fetch(request) {
		const path = new URL(request.url).pathname;
		if (path === "/auth.test") return Response.json(authFails ? { ok: false, error: "invalid_auth" } : { ok: true, user_id: "UBOT" });
		// Write methods send JSON; read methods (users.info, chat.getPermalink, ...) send a form.
		const body = (
			request.headers.get("content-type")?.startsWith("application/json")
				? await request.json()
				: Object.fromEntries(new URLSearchParams(await request.text()))
		) as Record<string, string>;
		if (path === "/chat.postMessage") {
			const ts = `900.${++nextTs}`;
			posts.push({ channel: body.channel as string, thread_ts: body.thread_ts, text: body.text as string, ts });
			return Response.json({ ok: true, ts, channel: body.channel });
		}
		if (path === "/reactions.add" || path === "/reactions.remove") {
			if (reactionError) return Response.json({ ok: false, error: reactionError });
			reactions.push({
				op: path === "/reactions.add" ? "add" : "remove",
				channel: body.channel as string,
				timestamp: body.timestamp as string,
				name: body.name as string,
			});
			return Response.json({ ok: true });
		}
		return Response.json({ ok: false, error: "unknown_method" });
	},
});
afterAll(() => slackApi.stop(true));

const secret = "signing-secret";

type Gate = { result: Partial<WaitResult>; release?: Promise<void> };

/**
 * The requester's words in a prompt the bridge built: the paragraph after the "Slack message from" header line.
 * These flow tests assert on what was asked; `slack.inbound.test.ts` covers the full prompt.
 */
function requestOf(prompt: string): string {
	return prompt.startsWith("Slack message from ") ? (prompt.split("\n\n")[1] ?? "") : prompt;
}

/**
 * A fake task layer. Each start/send returns the run id from `nextSend` (default: a new run, `started`), and each
 * run's wait resolves with `answer for <thread> <run>` unless a test holds it with a gate.
 */
function fakeTasks() {
	const calls: string[] = [];
	const gates = new Map<string, Gate>();
	let runCounter = 0;
	const state = {
		calls,
		gates,
		nextSend: undefined as { runId?: string; delivery?: string } | undefined,
		waitError: undefined as Error | undefined,
		threads: new Map<string, { title: string; status: string; link?: string }>([
			["thread-1", { title: "Fix it", status: "running", link: "https://t3.example/threads/env/thread-1" }],
		]),
	};
	const tasks = {
		async start(request: { project?: string; message: string; title?: string }) {
			calls.push(`start:${request.project ?? "default"}:${requestOf(request.message)}`);
			return { taskId: "thread-1", projectId: "p1", title: request.title ?? request.message, runId: `run-${++runCounter}`, raw: {} };
		},
		async send(taskId: string, message: string) {
			calls.push(`send:${taskId}:${requestOf(message)}`);
			const next = state.nextSend ?? { runId: `run-${++runCounter}`, delivery: "started" };
			state.nextSend = undefined;
			return { ...next, raw: {} };
		},
		async thread(taskId: string) {
			calls.push(`thread:${taskId}`);
			const thread = state.threads.get(taskId);
			if (!thread) throw new Error("unknown thread");
			return { threadId: taskId, ...thread };
		},
		async interrupt(taskId: string) {
			calls.push(`interrupt:${taskId}`);
			return { status: "interrupt_requested" };
		},
		async waitForResult(taskId: string, options: { runId?: string; timeoutMs?: number } = {}): Promise<WaitResult> {
			calls.push(`wait:${taskId}:${options.runId ?? ""}`);
			if (state.waitError) throw state.waitError;
			const gate = gates.get(options.runId ?? "");
			if (gate?.release) await gate.release;
			if (gate?.result.timedOut) await Bun.sleep(options.timeoutMs ?? 0);
			return {
				status: "completed",
				reply: `answer for ${taskId} ${options.runId}`,
				itemId: `item-${options.runId}`,
				runId: options.runId,
				timedOut: false,
				...gate?.result,
			};
		},
	};
	return { state, tasks: tasks as unknown as Tasks };
}

function makeBridge(options: { store?: Store; config?: Partial<SlackConfig>; waitTimeoutMs?: number } = {}) {
	const fake = fakeTasks();
	const store = options.store ?? new Store(":memory:");
	const bridge = new SlackBridge(
		{
			apiUrl: `http://127.0.0.1:${slackApi.port}`,
			botToken: "xoxb-test",
			signingSecret: secret,
			allowedUsers: new Set(["U1"]),
			allowedBots: new Set(["BHOOK"]),
			threadMode: "all",
			contextMessages: 30,
			channelProjects: new Map(),
			...options.config,
		},
		store,
		fake.tasks,
		{ waitTimeoutMs: options.waitTimeoutMs ?? 60_000, retryDelayMs: 1, maxFailures: 2 },
	);
	return { bridge, store, ...fake };
}

function signedRequest(payload: unknown): Request {
	const body = JSON.stringify(payload);
	const ts = String(Math.floor(Date.now() / 1000));
	const signature = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
	return new Request("http://bridge/slack/events", {
		method: "POST",
		body,
		headers: { "x-slack-request-timestamp": ts, "x-slack-signature": signature },
	});
}

let eventCounter = 0;
/** Delivers one event with a fresh event id. */
function deliver(bridge: SlackBridge, event: Record<string, unknown>): Promise<Response> {
	return bridge.handle(signedRequest({ type: "event_callback", event_id: `EvAuto${++eventCounter}`, event }));
}

async function until(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !predicate(); i++) await Bun.sleep(5);
}

/** Lets queued background event handlers run, then waits for every answer wait to end. */
async function settle(bridge: SlackBridge): Promise<void> {
	await Bun.sleep(30);
	await bridge.waiter.idle();
	await Bun.sleep(10);
}

const postsIn = (channel: string) => posts.filter((p) => p.channel === channel);
const reactionsOn = (channel: string, ts: string) =>
	reactions.filter((r) => r.channel === channel && r.timestamp === ts).map((r) => `${r.op}:${r.name}`);

describe("SlackBridge flow", () => {
	const { bridge, state } = makeBridge();
	const calls = state.calls;

	test("answers the URL verification challenge", async () => {
		const response = await bridge.handle(signedRequest({ type: "url_verification", challenge: "abc" }));
		expect(await response.json()).toEqual({ challenge: "abc" });
	});

	test("starts a thread on mention and posts the answer in the Slack thread", async () => {
		const response = await bridge.handle(
			signedRequest({
				type: "event_callback",
				event_id: "Ev1",
				event: { type: "app_mention", user: "U1", text: "<@B1> [web] fix it", channel: "C1", ts: "100.1" },
			}),
		);
		expect(response.status).toBe(200);
		await settle(bridge);
		expect(calls).toContain("start:web:fix it");
		const inThread = postsIn("C1");
		expect(inThread[0]?.text).toBe("Started <https://t3.example/threads/env/thread-1|fix it>. I will post the answer here.");
		expect(posts.at(-1)).toMatchObject({ channel: "C1", thread_ts: "100.1" });
		expect(posts.at(-1)?.text).toContain("answer for thread-1 run-1");
		expect(reactionsOn("C1", "100.1")).toEqual(["add:eyes", "remove:eyes", "add:white_check_mark"]);
	});

	test("routes a plain reply in an owned thread to the same T3 thread, with reactions instead of a text status", async () => {
		const before = posts.length;
		await bridge.handle(
			signedRequest({
				type: "event_callback",
				event_id: "Ev2",
				event: { type: "message", user: "U1", text: "also add a test", channel: "C1", ts: "100.5", thread_ts: "100.1" },
			}),
		);
		await settle(bridge);
		expect(calls).toContain("send:thread-1:also add a test");
		expect(posts.slice(before).map((p) => p.text)).toEqual(["*completed*\nanswer for thread-1 run-2"]);
		expect(reactionsOn("C1", "100.5")).toEqual(["add:eyes", "remove:eyes", "add:white_check_mark"]);
	});

	test("skips the message-event copy of a mention so T3 gets it once", async () => {
		const callCount = calls.length;
		await bridge.handle(
			signedRequest({
				type: "event_callback",
				event_id: "Ev4",
				event: { type: "message", user: "U1", text: "<@UBOT> [web] fix it", channel: "C1", ts: "100.1" },
			}),
		);
		await bridge.handle(
			signedRequest({
				type: "event_callback",
				event_id: "Ev5",
				event: { type: "message", user: "U1", text: "<@UBOT> more", channel: "C1", ts: "100.7", thread_ts: "100.1" },
			}),
		);
		await Bun.sleep(50);
		expect(calls.length).toBe(callCount);
	});

	test("accepts a reply a person sent through another app, and ignores the bot's own posts", async () => {
		const before = calls.length;
		await bridge.handle(
			signedRequest({
				type: "event_callback",
				event_id: "Ev6",
				event: { type: "message", user: "U1", bot_id: "BOTHER", text: "via app *Sent using* <@UCLAUDE>", channel: "C1", ts: "100.8", thread_ts: "100.1" },
			}),
		);
		await bridge.handle(
			signedRequest({
				type: "event_callback",
				event_id: "Ev7",
				event: { type: "message", user: "UBOT", bot_id: "BME", text: "my own post", channel: "C1", ts: "100.9", thread_ts: "100.1" },
			}),
		);
		await settle(bridge);
		expect(calls.slice(before).filter((c) => !c.startsWith("wait:"))).toEqual(["send:thread-1:via app *Sent using*"]);
	});

	test("forwards a thread reply that was also sent to the channel", async () => {
		const before = calls.length;
		await deliver(bridge, {
			type: "message",
			subtype: "thread_broadcast",
			user: "U1",
			text: "broadcast reply",
			channel: "C1",
			ts: "100.95",
			thread_ts: "100.1",
		});
		await settle(bridge);
		expect(calls.slice(before)).toContain("send:thread-1:broadcast reply");
	});

	test("ignores duplicate deliveries and unknown users", async () => {
		const callCount = calls.length;
		await bridge.handle(
			signedRequest({
				type: "event_callback",
				event_id: "Ev1",
				event: { type: "app_mention", user: "U1", text: "<@B1> again", channel: "C1", ts: "100.9" },
			}),
		);
		await bridge.handle(
			signedRequest({
				type: "event_callback",
				event_id: "Ev3",
				event: { type: "app_mention", user: "U9", text: "<@B1> hi", channel: "C1", ts: "101.0" },
			}),
		);
		await until(() => posts.some((p) => p.text.includes("not allowed")));
		expect(calls.length).toBe(callCount);
		expect(posts.at(-1)?.text).toContain("not allowed");
	});

	test("serves a mention from an allowed webhook once, even when both event copies arrive", async () => {
		const before = calls.length;
		const event = { bot_id: "BHOOK", text: "<@UBOT> [sync] job failed", channel: "C2", ts: "200.1" };
		await bridge.handle(signedRequest({ type: "event_callback", event_id: "Ev8", event: { ...event, type: "message", subtype: "bot_message" } }));
		await bridge.handle(signedRequest({ type: "event_callback", event_id: "Ev9", event: { ...event, type: "app_mention" } }));
		await settle(bridge);
		expect(calls.slice(before).filter((c) => c.startsWith("start:"))).toEqual(["start:sync:job failed"]);
		expect(posts.at(-1)).toMatchObject({ channel: "C2", thread_ts: "200.1" });
	});

	test("ignores webhook posts that are not allowed or do not mention this bot", async () => {
		const before = calls.length;
		await bridge.handle(signedRequest({ type: "event_callback", event_id: "Ev10", event: { type: "message", subtype: "bot_message", bot_id: "BOTHER", text: "<@UBOT> do it", channel: "C2", ts: "200.2" } }));
		await bridge.handle(signedRequest({ type: "event_callback", event_id: "Ev11", event: { type: "app_mention", bot_id: "BOTHER", text: "<@UBOT> do it", channel: "C2", ts: "200.3" } }));
		await bridge.handle(signedRequest({ type: "event_callback", event_id: "Ev12", event: { type: "message", subtype: "bot_message", bot_id: "BHOOK", text: "no mention", channel: "C2", ts: "200.4" } }));
		await Bun.sleep(50);
		expect(calls.length).toBe(before);
	});

	test("rejects a bad signature", async () => {
		const request = new Request("http://bridge/slack/events", {
			method: "POST",
			body: "{}",
			headers: { "x-slack-request-timestamp": String(Math.floor(Date.now() / 1000)), "x-slack-signature": "v0=bad" },
		});
		expect((await bridge.handle(request)).status).toBe(401);
	});
});

describe("thread commands", () => {
	/** Starts a linked thread in channel `channel` at ts 1.0 and waits for its first answer. */
	async function linkedBridge(channel: string, config: Partial<SlackConfig> = {}) {
		const made = makeBridge({ config });
		await deliver(made.bridge, { type: "app_mention", user: "U1", text: "<@UBOT> [web] fix it", channel, ts: "1.0" });
		await settle(made.bridge);
		return made;
	}
	const reply = (channel: string, text: string, ts: string) => ({ type: "message", user: "U1", text, channel, ts, thread_ts: "1.0" });
	const mention = (channel: string, text: string, ts: string) => ({ type: "app_mention", user: "U1", text, channel, ts, thread_ts: "1.0" });
	const sends = (calls: string[]) => calls.filter((c) => c.startsWith("send:"));

	test("unwatch stops forwarding plain replies; a mention still reaches the same T3 thread; watch resumes", async () => {
		const { bridge, state, store } = await linkedBridge("CW1");
		await deliver(bridge, mention("CW1", "<@UBOT> stop watching this thread, please!", "1.1"));
		await settle(bridge);
		expect(store.slackThread("CW1", "1.0")?.mode).toBe("mentions");
		expect(postsIn("CW1").at(-1)?.text).toBe(
			"Unwatched. I will forward only replies that mention me. Mention me with `watch` to forward every reply again.",
		);
		await deliver(bridge, reply("CW1", "note for a colleague", "1.2"));
		await deliver(bridge, mention("CW1", "<@UBOT> now fix the test", "1.3"));
		await settle(bridge);
		expect(sends(state.calls)).toEqual(["send:thread-1:now fix the test"]);
		await deliver(bridge, mention("CW1", "<@UBOT> watch", "1.4"));
		await settle(bridge);
		expect(postsIn("CW1").at(-1)?.text).toBe("Watching. I will forward every reply in this thread to T3.");
		await deliver(bridge, reply("CW1", "and the docs", "1.5"));
		await settle(bridge);
		expect(sends(state.calls)).toEqual(["send:thread-1:now fix the test", "send:thread-1:and the docs"]);
	});

	test("SLACK_THREAD_MODE=mentions links new threads in mentions mode", async () => {
		const { bridge, state, store } = await linkedBridge("CW2", { threadMode: "mentions" });
		expect(store.slackThread("CW2", "1.0")?.mode).toBe("mentions");
		await deliver(bridge, reply("CW2", "just chatting", "1.1"));
		await settle(bridge);
		expect(sends(state.calls)).toEqual([]);
	});

	test("a longer sentence that contains a command word is a prompt", async () => {
		const { bridge, state } = await linkedBridge("CW3");
		await deliver(bridge, mention("CW3", "<@UBOT> stop watching the deploy logs and fix the test", "1.1"));
		await settle(bridge);
		expect(sends(state.calls)).toEqual(["send:thread-1:stop watching the deploy logs and fix the test"]);
	});

	test("stop interrupts the T3 thread and keeps the watch mode", async () => {
		const { bridge, state, store } = await linkedBridge("CW4");
		await deliver(bridge, mention("CW4", "<@UBOT> stop", "1.1"));
		await settle(bridge);
		expect(state.calls).toContain("interrupt:thread-1");
		expect(postsIn("CW4").at(-1)?.text).toBe("Stopping the T3 run. Its queued messages are held.");
		expect(store.slackThread("CW4", "1.0")?.mode).toBe("all");
		expect(sends(state.calls)).toEqual([]);
	});

	test("status reports the T3 thread and the watch mode", async () => {
		const { bridge } = await linkedBridge("CW5");
		await deliver(bridge, mention("CW5", "<@UBOT> [web] Status?", "1.1"));
		await settle(bridge);
		expect(postsIn("CW5").at(-1)?.text).toBe(
			"T3 thread: <https://t3.example/threads/env/thread-1|Fix it>\nStatus: running\nWatch mode: all (every reply goes to T3)",
		);
	});

	test("help lists the commands, even in a thread with no link", async () => {
		const { bridge, state } = makeBridge();
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> help", channel: "CW6", ts: "5.0" });
		await settle(bridge);
		expect(postsIn("CW6").at(-1)?.text).toStartWith("Commands (mention me with one of these):");
		expect(state.calls).toEqual([]);
	});

	test("a command in a thread with no link says so", async () => {
		const { bridge, state } = makeBridge();
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> unwatch", channel: "CW7", ts: "5.0" });
		await settle(bridge);
		expect(postsIn("CW7").at(-1)?.text).toBe(
			"This Slack thread is not linked to a T3 thread. Mention me with a task to start one, or with `watch <T3 thread link>` to link one.",
		);
		expect(state.calls).toEqual([]);
	});

	test("watch <link> links a top-level message to an existing T3 thread", async () => {
		const { bridge, state, store } = makeBridge();
		state.threads.set("thr:42", { title: "Old work", status: "idle", link: "https://app.t3.codes/threads/env/thr%3A42" });
		await deliver(bridge, {
			type: "app_mention",
			user: "U1",
			text: "<@UBOT> watch <https://app.t3.codes/threads/env/thr%3A42|the thread>",
			channel: "CW8",
			ts: "6.0",
		});
		await settle(bridge);
		expect(store.slackThread("CW8", "6.0")).toEqual({ t3ThreadId: "thr:42", mode: "all" });
		expect(postsIn("CW8").at(-1)?.text).toBe(
			"Linked this Slack thread to <https://app.t3.codes/threads/env/thr%3A42|Old work>. I will forward every reply here to it.",
		);
		await deliver(bridge, { type: "message", user: "U1", text: "continue please", channel: "CW8", ts: "6.1", thread_ts: "6.0" });
		await settle(bridge);
		expect(sends(state.calls)).toEqual(["send:thr:42:continue please"]);
	});

	test("watch <id> for an unknown thread does not link", async () => {
		const { bridge, store } = makeBridge();
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> watch thr:404", channel: "CW9", ts: "7.0" });
		await settle(bridge);
		expect(store.slackThread("CW9", "7.0")).toBeUndefined();
		expect(postsIn("CW9").at(-1)?.text).toBe("I could not find T3 thread `thr:404`.");
	});

	test("bots and webhooks cannot run commands", async () => {
		const { bridge, state } = makeBridge();
		await deliver(bridge, { type: "message", subtype: "bot_message", bot_id: "BHOOK", text: "<@UBOT> stop", channel: "CW10", ts: "8.0" });
		await settle(bridge);
		expect(state.calls.filter((c) => !c.startsWith("wait:") && !c.startsWith("thread:"))).toEqual(["start:default:stop"]);
	});

	test("a 🔇 reaction on a bridge post mutes the thread and removing it unmutes", async () => {
		const { bridge, state, store } = await linkedBridge("CW11");
		const botPost = postsIn("CW11")[0] as Post;
		const reaction = (type: string, user: string, ts: string, name = "mute") => ({
			type,
			user,
			reaction: name,
			item: { type: "message", channel: "CW11", ts },
		});
		// Ignored: someone else's message, a user not allowed, another emoji.
		await deliver(bridge, reaction("reaction_added", "U1", "1.0"));
		await deliver(bridge, reaction("reaction_added", "U9", botPost.ts));
		await deliver(bridge, reaction("reaction_added", "U1", botPost.ts, "thumbsup"));
		await settle(bridge);
		expect(store.slackThread("CW11", "1.0")?.mode).toBe("all");

		await deliver(bridge, reaction("reaction_added", "U1", botPost.ts));
		await settle(bridge);
		expect(store.slackThread("CW11", "1.0")?.mode).toBe("mentions");
		expect(postsIn("CW11").at(-1)).toMatchObject({ thread_ts: "1.0", text: "Muted by 🔇. I will forward only replies that mention me." });
		await deliver(bridge, reply("CW11", "between us", "1.1"));
		await settle(bridge);
		expect(sends(state.calls)).toEqual([]);

		await deliver(bridge, reaction("reaction_removed", "U1", botPost.ts));
		await settle(bridge);
		expect(store.slackThread("CW11", "1.0")?.mode).toBe("all");
		expect(postsIn("CW11").at(-1)?.text).toBe("Unmuted. I will forward every reply in this thread to T3.");
	});
});

describe("answer waits", () => {
	test("two follow-ups during one run post each answer once", async () => {
		const { bridge, state } = makeBridge();
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> fix it", channel: "CA1", ts: "1.0" });
		await settle(bridge);
		// run-1 is done. Hold run-2 open while two more messages arrive: one steered into it, one queued after it.
		let release = () => {};
		state.gates.set("run-2", { result: {}, release: new Promise<void>((resolve) => (release = resolve)) });
		await deliver(bridge, { type: "message", user: "U1", text: "first", channel: "CA1", ts: "1.1", thread_ts: "1.0" });
		await until(() => state.calls.includes("wait:thread-1:run-2"));
		state.nextSend = { runId: "run-2", delivery: "steered" };
		await deliver(bridge, { type: "message", user: "U1", text: "second", channel: "CA1", ts: "1.2", thread_ts: "1.0" });
		await until(() => state.calls.includes("send:thread-1:second"));
		state.nextSend = { runId: "run-3", delivery: "queued" };
		await deliver(bridge, { type: "message", user: "U1", text: "third", channel: "CA1", ts: "1.3", thread_ts: "1.0" });
		await until(() => state.calls.includes("send:thread-1:third"));
		await Bun.sleep(20);
		expect(bridge.waiter.isWaiting("thread-1")).toBe(true);
		release();
		await settle(bridge);
		const answers = postsIn("CA1")
			.map((p) => p.text)
			.filter((t) => t.startsWith("*completed*"));
		expect(answers).toEqual([
			"*completed*\nanswer for thread-1 run-1",
			"*completed*\nanswer for thread-1 run-2",
			"*completed*\nanswer for thread-1 run-3",
		]);
		expect(state.calls.filter((c) => c === "wait:thread-1:run-2")).toHaveLength(1);
		expect(reactionsOn("CA1", "1.2")).toEqual(["add:eyes", "remove:eyes", "add:white_check_mark"]);
		expect(reactionsOn("CA1", "1.3")).toEqual(["add:eyes", "remove:eyes", "add:white_check_mark"]);
	});

	test("an assistant message already posted is not posted again", async () => {
		const { bridge, state } = makeBridge();
		state.gates.set("run-2", { result: { itemId: "item-run-1", reply: "same answer" } });
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> fix it", channel: "CA2", ts: "1.0" });
		await settle(bridge);
		await deliver(bridge, { type: "message", user: "U1", text: "anything new?", channel: "CA2", ts: "1.1", thread_ts: "1.0" });
		await settle(bridge);
		expect(postsIn("CA2").filter((p) => p.text.startsWith("*completed*"))).toHaveLength(1);
		expect(reactionsOn("CA2", "1.1")).toEqual(["add:eyes", "remove:eyes", "add:white_check_mark"]);
	});

	test("a failed run gets ❌", async () => {
		const { bridge, state } = makeBridge();
		state.gates.set("run-1", { result: { status: "failed", reply: "it broke" } });
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> fix it", channel: "CA3", ts: "1.0" });
		await settle(bridge);
		expect(postsIn("CA3").at(-1)?.text).toBe("*failed*\nit broke");
		expect(reactionsOn("CA3", "1.0")).toEqual(["add:eyes", "remove:eyes", "add:x"]);
	});

	test("without the reactions scope a follow-up falls back to the text status", async () => {
		const { bridge } = makeBridge();
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> fix it", channel: "CA4", ts: "1.0" });
		await settle(bridge);
		reactionError = "missing_scope";
		try {
			await deliver(bridge, { type: "message", user: "U1", text: "more", channel: "CA4", ts: "1.1", thread_ts: "1.0" });
			await settle(bridge);
		} finally {
			reactionError = undefined;
		}
		expect(postsIn("CA4").map((p) => p.text).slice(-2)).toEqual([
			"Sent to the same T3 thread. Working on it…",
			"*completed*\nanswer for thread-1 run-2",
		]);
	});

	test("a run past WAIT_TIMEOUT_MS is reported once with the T3 link", async () => {
		const { bridge, state } = makeBridge({ waitTimeoutMs: 40 });
		state.gates.set("run-1", { result: { timedOut: true } });
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> fix it", channel: "CA5", ts: "1.0" });
		await settle(bridge);
		const texts = postsIn("CA5").map((p) => p.text);
		expect(texts.filter((t) => t.startsWith("No answer after"))).toEqual([
			"No answer after 0 min, so I stopped waiting. Follow it in T3: https://t3.example/threads/env/thread-1",
		]);
		expect(texts.some((t) => t.startsWith("*completed*"))).toBe(false);
	});

	test("gives up after repeated T3 failures and says so", async () => {
		const { bridge, state } = makeBridge();
		state.waitError = new Error("T3 down");
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> fix it", channel: "CA6", ts: "1.0" });
		await settle(bridge);
		expect(postsIn("CA6").at(-1)?.text).toBe("The bridge could not reach T3. Check its logs.");
		expect(reactionsOn("CA6", "1.0")).toEqual(["add:eyes", "remove:eyes", "add:x"]);
	});

	test("two Slack threads linked to one T3 thread each get their own run's answer", async () => {
		const { bridge, state } = makeBridge();
		let release = () => {};
		state.gates.set("run-1", { result: {}, release: new Promise<void>((resolve) => (release = resolve)) });
		// S1 starts run-1, which is held.
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> fix it", channel: "CB1", ts: "1.0" });
		await until(() => state.calls.includes("wait:thread-1:run-1"));
		// S2 is linked to the same T3 thread and queues run-2 while run-1 is still going.
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> watch thread-1", channel: "CB1", ts: "2.0" });
		await until(() => postsIn("CB1").some((p) => p.text.startsWith("Linked this Slack thread")));
		state.nextSend = { runId: "run-2", delivery: "queued" };
		await deliver(bridge, { type: "message", user: "U1", text: "and this", channel: "CB1", ts: "2.1", thread_ts: "2.0" });
		await until(() => state.calls.includes("send:thread-1:and this"));
		release();
		await settle(bridge);
		const answers = postsIn("CB1")
			.filter((p) => p.text.startsWith("*completed*"))
			.map((p) => [p.thread_ts, p.text]);
		expect(answers).toEqual([
			["1.0", "*completed*\nanswer for thread-1 run-1"],
			["2.0", "*completed*\nanswer for thread-1 run-2"],
		]);
	});

	test("an answer cannot ping a whole channel or a user group", async () => {
		const { bridge, state } = makeBridge();
		state.gates.set("run-1", { result: { reply: "Done <!channel>, <!here|here> <!everyone> <!subteam^S1|@devs> <!subteam^S2>; ask <@U2> in <#C9|ops>" } });
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> fix it", channel: "CB2", ts: "1.0" });
		await settle(bridge);
		expect(postsIn("CB2").at(-1)?.text).toBe("*completed*\nDone @channel, @here @everyone @devs @group; ask <@U2> in <#C9|ops>");
	});

	test("a timed-out wait marks every forwarded message ❌, not only the current run's", async () => {
		const { bridge, state } = makeBridge({ waitTimeoutMs: 80 });
		state.gates.set("run-1", { result: { timedOut: true } });
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> fix it", channel: "CB3", ts: "1.0" });
		await until(() => state.calls.includes("wait:thread-1:run-1"));
		state.nextSend = { runId: "run-2", delivery: "queued" };
		await deliver(bridge, { type: "message", user: "U1", text: "more", channel: "CB3", ts: "1.1", thread_ts: "1.0" });
		await settle(bridge);
		expect(postsIn("CB3").filter((p) => p.text.startsWith("No answer after"))).toHaveLength(1);
		expect(reactionsOn("CB3", "1.0")).toEqual(["add:eyes", "remove:eyes", "add:x"]);
		expect(reactionsOn("CB3", "1.1")).toEqual(["add:eyes", "remove:eyes", "add:x"]);
	});

	test("giving up marks every forwarded message ❌, including later runs'", async () => {
		const { bridge, state } = makeBridge();
		let release = () => {};
		state.gates.set("run-1", { result: {}, release: new Promise<void>((resolve) => (release = resolve)) });
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> fix it", channel: "CB4", ts: "1.0" });
		await until(() => state.calls.includes("wait:thread-1:run-1"));
		state.nextSend = { runId: "run-2", delivery: "queued" };
		await deliver(bridge, { type: "message", user: "U1", text: "second", channel: "CB4", ts: "1.1", thread_ts: "1.0" });
		await until(() => state.calls.includes("send:thread-1:second"));
		state.nextSend = { runId: "run-3", delivery: "queued" };
		await deliver(bridge, { type: "message", user: "U1", text: "third", channel: "CB4", ts: "1.2", thread_ts: "1.0" });
		await until(() => state.calls.includes("send:thread-1:third"));
		state.waitError = new Error("T3 down");
		release();
		await settle(bridge);
		expect(reactionsOn("CB4", "1.0")).toEqual(["add:eyes", "remove:eyes", "add:white_check_mark"]);
		expect(reactionsOn("CB4", "1.1")).toEqual(["add:eyes", "remove:eyes", "add:x"]);
		expect(reactionsOn("CB4", "1.2")).toEqual(["add:eyes", "remove:eyes", "add:x"]);
		expect(postsIn("CB4").at(-1)?.text).toBe("The bridge could not reach T3. Check its logs.");
	});

	test("a wait dropped as expired at boot marks its messages ❌", async () => {
		const store = new Store(":memory:");
		store.upsertWait({ t3ThreadId: "gone", channel: "CB5", threadTs: "1.0", deadline: Date.now() - 1 });
		store.addWaitRun("gone", "run-1");
		store.addWaitRun("gone", "run-2");
		store.addWaitMessage("gone", { channel: "CB5", ts: "1.0", runId: "run-1" });
		store.addWaitMessage("gone", { channel: "CB5", ts: "1.1", runId: "run-2" });
		const { bridge } = makeBridge({ store });
		expect(bridge.resumeWaits()).toBe(0);
		await settle(bridge);
		expect(reactionsOn("CB5", "1.0")).toEqual(["remove:eyes", "add:x"]);
		expect(reactionsOn("CB5", "1.1")).toEqual(["remove:eyes", "add:x"]);
		expect(store.takeAllWaitMessages("gone")).toEqual([]);
		expect(postsIn("CB5")).toEqual([]);
	});

	test("a restarted bridge resumes stored waits and drops expired ones", async () => {
		const store = new Store(":memory:");
		store.linkSlackThread("CA7", "1.0", "thread-1");
		store.upsertWait({ t3ThreadId: "thread-1", channel: "CA7", threadTs: "1.0", deadline: Date.now() + 60_000 });
		store.addWaitRun("thread-1", "run-9");
		store.addWaitMessage("thread-1", { channel: "CA7", ts: "1.0", runId: "run-9" });
		store.upsertWait({ t3ThreadId: "old", channel: "CA7", threadTs: "2.0", deadline: Date.now() - 1 });
		store.addWaitRun("old", "run-0");
		const { bridge } = makeBridge({ store });
		expect(bridge.resumeWaits()).toBe(1);
		await settle(bridge);
		expect(postsIn("CA7").map((p) => p.text)).toEqual(["*completed*\nanswer for thread-1 run-9"]);
		expect(reactionsOn("CA7", "1.0")).toEqual(["remove:eyes", "add:white_check_mark"]);
		expect(store.waits()).toEqual([]);
	});
});

describe("own posts", () => {
	test("without its own user id the bridge ignores DMs instead of answering its own refusal", async () => {
		const { bridge, state } = makeBridge();
		authFails = true;
		try {
			// The bridge's own DM post arrives as a message from a user it does not know is itself.
			await deliver(bridge, { type: "message", channel_type: "im", user: "UBOT", text: "You are not allowed to use this bridge.", channel: "DLOOP", ts: "1.0" });
			await deliver(bridge, { type: "message", channel_type: "im", user: "U1", text: "do it", channel: "DLOOP", ts: "1.1" });
			await settle(bridge);
		} finally {
			authFails = false;
		}
		expect(postsIn("DLOOP")).toEqual([]);
		expect(state.calls).toEqual([]);
	});

	test("an event for a message the bridge posted is never handled", async () => {
		const { bridge, state } = makeBridge();
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> fix it", channel: "COWN", ts: "1.0" });
		await settle(bridge);
		const own = postsIn("COWN")[0] as Post;
		const before = posts.length;
		// An event whose channel and ts are a recorded bridge post, even one claiming another author, is skipped.
		await deliver(bridge, { type: "app_mention", user: "U1", text: "<@UBOT> again", channel: "COWN", ts: own.ts, thread_ts: "1.0" });
		await settle(bridge);
		expect(posts.length).toBe(before);
		expect(state.calls.filter((c) => c.startsWith("send:"))).toEqual([]);
	});
});
