import { afterAll, describe, expect, spyOn, test } from "bun:test";
import type { Config, SlackConfig } from "./config.ts";
import { fakeSlack, makeBridge } from "./fake-slack.ts";
import { createRouter } from "./routes.ts";
import { HISTORY_MAX_LIMIT, historyMessages, parseHistoryQuery } from "./slack-history.ts";
import { OutboundError } from "./slack-outbound.ts";
import type { T3Client } from "./t3-client.ts";

// GET /v1/slack/history through the real router: the tokens, the channel allowlist, the query checks, paging, and
// what leaves the bridge of each Slack message.

const slack = fakeSlack();
afterAll(() => slack.server.stop(true));

const BRIDGE_TOKEN = "b".repeat(32);
const AGENT_TOKEN = "a".repeat(32);

/** An error report as an incoming webhook posts it: a bot message with one attachment. */
function report(ts: string, text: string): Record<string, unknown> {
	return {
		type: "message",
		subtype: "bot_message",
		ts,
		bot_id: "BHOOK",
		username: "one-infra",
		text,
		attachments: [{ id: 1, color: "d00000", text: "```boom```", fields: [{ title: "namespace", value: "ns-1", short: true }], footer: "operator v1 · a2dac3ba", ts: 1000 }],
		blocks: [{ type: "section" }],
		team: "T1",
	};
}

// Newest first, as Slack returns them. 1003.0002 is a thread reply that was also sent to the channel.
slack.history.set("CREAD", [
	report("1004.0001", "fourth"),
	{ type: "message", subtype: "thread_broadcast", ts: "1003.0002", thread_ts: "1001.0001", user: "U2", text: "also sent to the channel" },
	{ type: "message", ts: "1003.0001", user: "U1", text: "a person writing", client_msg_id: "x", files: [{ url_private: "https://files.slack.com/secret" }] },
	report("1002.0001", "second"),
	{ ...report("1001.0001", "first"), thread_ts: "1001.0001", reply_count: 1 },
]);

function setup(slackConfig: Partial<SlackConfig> = {}, withSlack = true) {
	const made = makeBridge(slack, { readChannels: new Set(["CREAD", "CEMPTY"]), ...slackConfig });
	const config = { bridgeToken: BRIDGE_TOKEN, agentToken: AGENT_TOKEN, slack: withSlack ? made.config : undefined } as Config;
	const router = createRouter({ config, store: made.store, t3: {} as T3Client, tasks: made.tasks, slack: withSlack ? made.bridge : undefined });
	// `null` sends no Authorization header.
	const call = (query: string, token: string | null = AGENT_TOKEN, method = "GET") =>
		router(new Request(`http://bridge/v1/slack/history${query}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} }));
	return { ...made, call };
}

type Page = { channel: string; messages: Record<string, unknown>[]; hasMore: boolean; nextCursor: string | null };

describe("GET /v1/slack/history", () => {
	test("accepts the agent token and the bridge token, and nothing else", async () => {
		const { call } = setup();
		expect((await call("?channel=CREAD", AGENT_TOKEN)).status).toBe(200);
		expect((await call("?channel=CREAD", BRIDGE_TOKEN)).status).toBe(200);
		const before = slack.calls.length;
		for (const token of [null, "c".repeat(32)]) {
			const response = await call("?channel=CREAD", token);
			expect(response.status).toBe(401);
			expect(await response.json()).toEqual({ error: "unauthorized" });
		}
		// The agent token reads; it gets no other method on this path.
		expect((await call("?channel=CREAD", AGENT_TOKEN, "POST")).status).toBe(401);
		expect(slack.calls.length).toBe(before);
	});

	test("returns the top-level messages of the window, newest first, with only the documented fields", async () => {
		const { call } = setup();
		const response = await call("?channel=CREAD&oldest=1001&latest=1005&limit=200&cursor=");
		expect(response.status).toBe(200);
		const page = (await response.json()) as Page;
		expect(page).toMatchObject({ channel: "CREAD", hasMore: false, nextCursor: null });
		expect(page.messages.map((message) => message.ts)).toEqual(["1004.0001", "1003.0001", "1002.0001", "1001.0001"]);
		expect(page.messages[0]).toEqual({
			type: "message",
			subtype: "bot_message",
			ts: "1004.0001",
			bot_id: "BHOOK",
			username: "one-infra",
			text: "fourth",
			attachments: [{ id: 1, color: "d00000", text: "```boom```", fields: [{ title: "namespace", value: "ns-1", short: true }], footer: "operator v1 · a2dac3ba", ts: 1000 }],
		});
		expect(page.messages[1]).toEqual({ type: "message", ts: "1003.0001", user: "U1", text: "a person writing" });
		expect(slack.called("conversations.history").at(-1)).toEqual({ channel: "CREAD", limit: "200", oldest: "1001", latest: "1005" });
	});

	test("pages with nextCursor until hasMore is false", async () => {
		const { call } = setup();
		const first = (await (await call("?channel=CREAD&limit=2")).json()) as Page;
		expect(first.messages.map((message) => message.ts)).toEqual(["1004.0001"]);
		expect(first).toMatchObject({ hasMore: true, nextCursor: "page:2" });
		const second = (await (await call(`?channel=CREAD&limit=2&cursor=${encodeURIComponent(first.nextCursor as string)}`)).json()) as Page;
		expect(second.messages.map((message) => message.ts)).toEqual(["1003.0001", "1002.0001"]);
		expect(second.hasMore).toBe(true);
		const third = (await (await call(`?channel=CREAD&limit=2&cursor=${encodeURIComponent(second.nextCursor as string)}`)).json()) as Page;
		expect(third).toEqual({ channel: "CREAD", messages: [expect.objectContaining({ ts: "1001.0001" })], hasMore: false, nextCursor: null });
	});

	test("the window is exclusive at both ends, and an empty channel answers an empty page", async () => {
		const { call } = setup();
		const page = (await (await call("?channel=CREAD&oldest=1002.0001&latest=1004.0001")).json()) as Page;
		expect(page.messages.map((message) => message.ts)).toEqual(["1003.0001"]);
		expect(await (await call("?channel=CEMPTY")).json()).toEqual({ channel: "CEMPTY", messages: [], hasMore: false, nextCursor: null });
	});

	test("caps limit at Slack's page and defaults to it", async () => {
		const { call } = setup();
		await call("?channel=CREAD&limit=5000");
		expect(slack.called("conversations.history").at(-1)?.limit).toBe(String(HISTORY_MAX_LIMIT));
		await call("?channel=CREAD");
		expect(slack.called("conversations.history").at(-1)?.limit).toBe(String(HISTORY_MAX_LIMIT));
		await call("?channel=CREAD&limit=7");
		expect(slack.called("conversations.history").at(-1)?.limit).toBe("7");
	});

	test("refuses a channel outside SLACK_READ_CHANNELS before any Slack call", async () => {
		const { call } = setup({ postChannels: new Set(["CPOST"]) });
		const before = slack.calls.length;
		for (const channel of ["CSECRET", "CPOST"]) {
			const response = await call(`?channel=${channel}`);
			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ error: `Channel ${channel} is not in SLACK_READ_CHANNELS.` });
		}
		expect(slack.calls.length).toBe(before);
	});

	test("an empty SLACK_READ_CHANNELS turns the route off, and so does Slack being off", async () => {
		const before = slack.calls.length;
		for (const { call } of [setup({ readChannels: new Set() }), setup({ readChannels: undefined }), setup({}, false)]) {
			expect((await call("?channel=CREAD", BRIDGE_TOKEN)).status).toBe(404);
			expect((await call("?channel=CREAD", AGENT_TOKEN)).status).toBe(404);
		}
		expect(slack.calls.length).toBe(before);
	});

	test("rejects bad parameters with 400 before any Slack call", async () => {
		const { call } = setup();
		const before = slack.calls.length;
		for (const query of [
			"",
			"?channel=",
			"?channel=CREAD&oldest=yesterday",
			"?channel=CREAD&oldest=2026-12-24T12:00:00Z",
			"?channel=CREAD&latest=-5",
			"?channel=CREAD&latest=1001.0001.2",
			"?channel=CREAD&limit=0",
			"?channel=CREAD&limit=-1",
			"?channel=CREAD&limit=2.5",
			"?channel=CREAD&limit=many",
			`?channel=CREAD&cursor=${"x".repeat(501)}`,
		]) {
			const response = await call(query);
			expect([query, response.status]).toEqual([query, 400]);
		}
		expect(slack.calls.length).toBe(before);
	});

	test("reports Slack's refusal as 502 and logs neither message text nor a token", async () => {
		const { call } = setup();
		const logs = [spyOn(console, "error"), spyOn(console, "warn"), spyOn(console, "log")];
		for (const log of logs) log.mockImplementation(() => {});
		slack.failures.set("conversations.history", "not_in_channel");
		try {
			const response = await call("?channel=CREAD");
			expect(response.status).toBe(502);
			expect(await response.json()).toEqual({ error: "Slack refused the read: not_in_channel." });
			slack.failures.delete("conversations.history");
			expect((await call("?channel=CREAD")).status).toBe(200);
			const logged = logs.flatMap((log) => log.mock.calls.flat().map(String)).join("\n");
			expect(logged).toContain("slack conversations.history failed: not_in_channel");
			for (const secret of ["fourth", "a person writing", "boom", AGENT_TOKEN, BRIDGE_TOKEN, "xoxb-test"]) expect(logged).not.toContain(secret);
		} finally {
			slack.failures.delete("conversations.history");
			for (const log of logs) log.mockRestore();
		}
	});

	test("a cursor Slack does not know is the caller's mistake: 400", async () => {
		const { call } = setup();
		const logs = spyOn(console, "error").mockImplementation(() => {});
		try {
			const response = await call("?channel=CREAD&cursor=not-a-cursor");
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({ error: "Slack refused the read: invalid_cursor." });
		} finally {
			logs.mockRestore();
		}
	});
});

describe("history helpers", () => {
	test("parseHistoryQuery checks the allowlist before the other parameters", () => {
		const parse = (query: string, allowed: string[]) => {
			try {
				return parseHistoryQuery(new URLSearchParams(query), new Set(allowed));
			} catch (error) {
				return (error as OutboundError).status;
			}
		};
		expect(parse("channel=CNO&limit=many", ["CREAD"])).toBe(403);
		expect(parse("channel=CREAD&limit=many", [])).toBe(404);
		expect(parse("channel= CREAD &oldest=1.5&latest=20&limit=3&cursor=abc=", ["CREAD"])).toEqual({
			channel: "CREAD",
			oldest: "1.5",
			latest: "20",
			limit: 3,
			cursor: "abc=",
		});
		expect(() => parseHistoryQuery(new URLSearchParams(""), new Set(["CREAD"]))).toThrow(OutboundError);
	});

	test("historyMessages drops thread replies and everything that is not a documented field", () => {
		expect(
			historyMessages([
				{ ts: "2.0", thread_ts: "1.0", text: "reply" },
				{ ts: "1.0", thread_ts: "1.0", text: "parent", reply_count: 3, user: 7, attachments: "none" },
				null,
				"text",
			]),
		).toEqual([{ ts: "1.0", text: "parent" }]);
	});
});
