import { afterAll, describe, expect, test } from "bun:test";
import type { Config } from "./config.ts";
import { deliver, fakeSlack, makeBridge, settle } from "./fake-slack.ts";
import { authorize, createRouter } from "./routes.ts";
import { OutboundError, outboundParts, parseOutbound } from "./slack-outbound.ts";
import type { SlackConfig } from "./config.ts";
import type { T3Client } from "./t3-client.ts";

// POST /v1/slack/posts and GET /v1/slack/alerts through the real router: the agent token, the channel allowlist,
// formatting, and linking the post's Slack thread to the T3 thread that wrote it.

const slack = fakeSlack();
afterAll(() => slack.server.stop(true));

const BRIDGE_TOKEN = "b".repeat(32);
const AGENT_TOKEN = "a".repeat(32);

function setup(slackConfig: Partial<SlackConfig> = {}, agentToken: string | undefined = AGENT_TOKEN) {
	const made = makeBridge(slack, { postChannels: new Set(["CPOST", "CREPORT"]), ...slackConfig });
	const t3 = {
		async startLogin() {
			return "https://t3.example/oauth";
		},
		async connect() {
			return {};
		},
		async finishLogin() {},
	} as unknown as T3Client;
	const config = { bridgeToken: BRIDGE_TOKEN, agentToken, slack: made.config } as Config;
	const router = createRouter({ config, store: made.store, t3, tasks: made.tasks, slack: made.bridge });
	const call = (method: string, path: string, token: string | undefined, body?: unknown) =>
		router(
			new Request(`http://bridge${path}`, {
				method,
				headers: token ? { authorization: `Bearer ${token}` } : {},
				...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
			}),
		);
	return { ...made, router, call };
}

describe("authorize", () => {
	const config = { bridgeToken: BRIDGE_TOKEN, agentToken: AGENT_TOKEN };
	const request = (token: string) => new Request("http://bridge/v1/x", { headers: { authorization: `Bearer ${token}` } });
	test("tells the full token from the agent token", () => {
		expect(authorize(request(BRIDGE_TOKEN), config)).toBe("full");
		expect(authorize(request(AGENT_TOKEN), config)).toBe("agent");
		expect(authorize(request("c".repeat(32)), config)).toBeUndefined();
		expect(authorize(request(AGENT_TOKEN), { bridgeToken: BRIDGE_TOKEN, agentToken: undefined })).toBeUndefined();
		expect(authorize(new Request("http://bridge/v1/x"), config)).toBeUndefined();
	});
});

describe("agent token", () => {
	test("is accepted on the Slack post and alert routes only", async () => {
		const { call } = setup();
		expect((await call("GET", "/v1/slack/alerts", AGENT_TOKEN)).status).toBe(200);
		expect((await call("POST", "/v1/slack/posts", AGENT_TOKEN, { channel: "CPOST", text: "hi" })).status).toBe(200);
		for (const [method, path] of [
			["GET", "/v1/projects"],
			["POST", "/v1/tasks"],
			["POST", "/v1/t3/login"],
			["GET", "/v1/t3/status"],
			["GET", "/v1/tasks/x"],
			["POST", "/v1/tasks/x/messages"],
			["POST", "/v1/slack/alerts"],
			["GET", "/v1/slack/posts"],
			["POST", "/v1/slack/history"],
		] as const) {
			const response = await call(method, path, AGENT_TOKEN, method === "POST" ? { message: "x" } : undefined);
			expect([method, path, response.status]).toEqual([method, path, 401]);
		}
	});

	test("BRIDGE_TOKEN keeps working everywhere, including the new routes", async () => {
		const { call } = setup();
		expect((await call("POST", "/v1/t3/login", BRIDGE_TOKEN)).status).toBe(200);
		expect((await call("GET", "/v1/slack/alerts", BRIDGE_TOKEN)).status).toBe(200);
		expect((await call("POST", "/v1/slack/posts", BRIDGE_TOKEN, { channel: "CPOST", text: "hi" })).status).toBe(200);
		expect((await call("GET", "/v1/slack/alerts", undefined)).status).toBe(401);
	});
});

describe("POST /v1/slack/posts", () => {
	test("posts formatted text and returns the channel, ts and permalink", async () => {
		const { call } = setup();
		const response = await call("POST", "/v1/slack/posts", AGENT_TOKEN, { channel: "CPOST", text: "## Report\n**All green** <!channel>" });
		const body = (await response.json()) as { channel: string; ts: string; permalink: string };
		expect(response.status).toBe(200);
		const post = slack.posts.find((p) => p.ts === body.ts);
		expect(body).toEqual({ channel: "CPOST", ts: post?.ts as string, permalink: `https://acme.slack.com/archives/CPOST/p${post?.ts.replace(".", "")}` });
		expect(post).toMatchObject({ channel: "CPOST", text: "*Report*\n*All green* @channel" });
		expect(post?.thread_ts).toBeUndefined();
	});

	test("refuses a channel outside SLACK_POST_CHANNELS before any Slack call", async () => {
		const { call } = setup();
		const before = slack.calls.length;
		const response = await call("POST", "/v1/slack/posts", AGENT_TOKEN, { channel: "CSECRET", text: "hi" });
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ error: "Channel CSECRET is not in SLACK_POST_CHANNELS." });
		expect(slack.calls.length).toBe(before);
	});

	test("an empty SLACK_POST_CHANNELS turns the route off", async () => {
		const { call } = setup({ postChannels: new Set() });
		const before = slack.calls.length;
		const response = await call("POST", "/v1/slack/posts", BRIDGE_TOKEN, { channel: "CPOST", text: "hi" });
		expect(response.status).toBe(404);
		expect(slack.calls.length).toBe(before);
	});

	test("rejects bad input with 400 and a body over 128 KiB", async () => {
		const { call } = setup();
		for (const body of [
			{ channel: "CPOST" },
			{ channel: "CPOST", text: "  " },
			{ channel: "CPOST", text: "x", threadTs: "abc" },
			{ channel: "CPOST", text: "x", taskId: "t", mode: "sometimes" },
			{ channel: "CPOST", text: "x", mode: "all" },
			[1, 2],
		]) {
			expect((await call("POST", "/v1/slack/posts", AGENT_TOKEN, body)).status).toBe(400);
		}
		expect((await call("POST", "/v1/slack/posts", AGENT_TOKEN, "not json")).status).toBe(400);
		const huge = await call("POST", "/v1/slack/posts", AGENT_TOKEN, { channel: "CPOST", text: "x".repeat(130 * 1024) });
		expect(huge.status).toBe(400);
		expect(await huge.json()).toEqual({ error: "Body too large (max 128 KiB)." });
	});

	test("a long text is split into thread replies under the first message", async () => {
		const { call } = setup();
		const paragraphs = Array.from({ length: 6 }, (_, i) => `Paragraph ${i} ${"word ".repeat(300)}`).join("\n\n");
		const response = await call("POST", "/v1/slack/posts", AGENT_TOKEN, { channel: "CREPORT", text: paragraphs });
		const { ts } = (await response.json()) as { ts: string };
		const parts = slack.postsIn("CREPORT").filter((p) => p.ts === ts || p.thread_ts === ts);
		expect(parts.length).toBeGreaterThan(1);
		expect(parts.every((p) => p.text.length <= 4000)).toBe(true);
		expect(parts.slice(1).every((p) => p.thread_ts === ts)).toBe(true);
	});

	test("reports Slack's refusal as 502", async () => {
		const { call } = setup();
		slack.failures.set("chat.postMessage", "not_in_channel");
		try {
			const response = await call("POST", "/v1/slack/posts", AGENT_TOKEN, { channel: "CPOST", text: "hi" });
			expect(response.status).toBe(502);
			expect(await response.json()).toEqual({ error: "Slack refused the post: not_in_channel." });
		} finally {
			slack.failures.delete("chat.postMessage");
		}
	});

	test("with taskId the post's thread is linked, so a reply reaches that T3 thread and its answer is posted there", async () => {
		const { call, store, bridge, state } = setup();
		state.threads.set("thr:report", { threadId: "thr:report", title: "Nightly report", status: "idle" });
		const response = await call("POST", "/v1/slack/posts", AGENT_TOKEN, { channel: "CPOST", text: "Nightly report: 2 failures", taskId: "thr:report" });
		const { ts } = (await response.json()) as { ts: string };
		expect(store.slackThread("CPOST", ts)).toEqual({ t3ThreadId: "thr:report", mode: "all", lastTs: ts });
		await deliver(bridge, { type: "message", user: "U1", text: "why did the second one fail?", channel: "CPOST", ts: "9999.1", thread_ts: ts });
		await settle(bridge);
		expect(state.calls).toContain("send:thr:report");
		expect(state.prompts.at(-1)).toContain("why did the second one fail?");
		expect(slack.postsIn("CPOST").at(-1)).toMatchObject({ thread_ts: ts, text: expect.stringContaining("answer run-1") });
	});

	test("taskId with threadTs links the existing thread with the requested mode", async () => {
		const { call, store } = setup();
		const response = await call("POST", "/v1/slack/posts", AGENT_TOKEN, {
			channel: "CPOST",
			text: "Update",
			taskId: "thr:x",
			threadTs: "1234.5678",
			mode: "mentions",
		});
		const { ts } = (await response.json()) as { ts: string };
		expect(slack.posts.find((p) => p.ts === ts)?.thread_ts).toBe("1234.5678");
		expect(store.slackThread("CPOST", "1234.5678")).toEqual({ t3ThreadId: "thr:x", mode: "mentions", lastTs: ts });
	});

	test("a Slack thread linked to another T3 thread is refused with 409 before any Slack call", async () => {
		const { call, store } = setup();
		store.linkSlackThread("CPOST", "2000.0001", "thr:human", "all");
		store.setLastForwarded("CPOST", "2000.0001", "2000.0005");
		const before = slack.calls.length;
		const response = await call("POST", "/v1/slack/posts", AGENT_TOKEN, {
			channel: "CPOST",
			text: "Taking over",
			taskId: "thr:agent",
			threadTs: "2000.0001",
			mode: "mentions",
		});
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "This Slack thread is already linked to another T3 thread." });
		expect(slack.calls.length).toBe(before);
		expect(store.slackThread("CPOST", "2000.0001")).toEqual({ t3ThreadId: "thr:human", mode: "all", lastTs: "2000.0005" });
	});

	test("a post in a thread already linked to the same T3 thread keeps its mode and catch-up point", async () => {
		const { call, store } = setup();
		store.linkSlackThread("CPOST", "3000.0001", "thr:same", "mentions");
		store.setLastForwarded("CPOST", "3000.0001", "3000.0005");
		const response = await call("POST", "/v1/slack/posts", AGENT_TOKEN, {
			channel: "CPOST",
			text: "Progress update",
			taskId: "thr:same",
			threadTs: "3000.0001",
			mode: "all",
		});
		expect(response.status).toBe(200);
		const { ts } = (await response.json()) as { ts: string };
		expect(slack.posts.find((p) => p.ts === ts)).toMatchObject({ thread_ts: "3000.0001", text: "Progress update" });
		expect(store.slackThread("CPOST", "3000.0001")).toEqual({ t3ThreadId: "thr:same", mode: "mentions", lastTs: "3000.0005" });
	});

	test("a post in a thread with no link links it as before", async () => {
		const { call, store } = setup();
		const response = await call("POST", "/v1/slack/posts", AGENT_TOKEN, { channel: "CPOST", text: "Hi", taskId: "thr:new", threadTs: "4000.0001" });
		const { ts } = (await response.json()) as { ts: string };
		expect(store.slackThread("CPOST", "4000.0001")).toEqual({ t3ThreadId: "thr:new", mode: "all", lastTs: ts });
	});
});

describe("outbound helpers", () => {
	test("parseOutbound checks the allowlist first", () => {
		expect(() => parseOutbound({ channel: "CNO", text: "" }, new Set(["CPOST"]))).toThrow(OutboundError);
		try {
			parseOutbound({ channel: "CNO" }, new Set(["CPOST"]));
		} catch (error) {
			expect((error as OutboundError).status).toBe(403);
		}
		expect(parseOutbound({ channel: "CPOST", text: "x", taskId: " t " }, new Set(["CPOST"]))).toEqual({ channel: "CPOST", text: "x", taskId: "t" });
	});

	test("outboundParts converts Markdown and defuses broadcasts", () => {
		expect(outboundParts("**hi** <!here|here> [docs](https://x.example)")).toEqual(["*hi* @here <https://x.example|docs>"]);
		expect(outboundParts("<!subteam^S1|@devs> <!subteam^S2> <!everyone> <@U1>")).toEqual(["@devs @group @everyone <@U1>"]);
	});
});
