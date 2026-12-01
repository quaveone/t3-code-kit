import { describe, expect, test } from "bun:test";
import { parseCommand, threadIdFromRef } from "./commands.ts";

describe("parseCommand", () => {
	const cases: [string, ReturnType<typeof parseCommand>][] = [
		["<@UBOT> unwatch", { kind: "unwatch" }],
		["<@UBOT> stop watching this thread", { kind: "unwatch" }],
		["stop watching this thread @bot".replace("@bot", "<@UBOT>"), { kind: "unwatch" }],
		["<@UBOT> Stop watching this thread, please!", { kind: "unwatch" }],
		["<@UBOT> mute", { kind: "unwatch" }],
		["<@UBOT> para de acompanhar essa thread", { kind: "unwatch" }],
		["<@UBOT> pare de acompanhar por favor.", { kind: "unwatch" }],
		["<@UBOT> watch", { kind: "watch" }],
		["<@UBOT> WATCH this thread.", { kind: "watch" }],
		["<@UBOT> resume watching", { kind: "watch" }],
		["<@UBOT> unmute", { kind: "watch" }],
		["<@UBOT> acompanhe", { kind: "watch" }],
		["<@UBOT> acompanhar essa thread", { kind: "watch" }],
		["<@UBOT> stop", { kind: "stop" }],
		["<@UBOT> stop!", { kind: "stop" }],
		["<@UBOT> interrupt", { kind: "stop" }],
		["<@UBOT> cancel please", { kind: "stop" }],
		["<@UBOT> pare", { kind: "stop" }],
		["<@UBOT> para", { kind: "stop" }],
		["<@UBOT> status?", { kind: "status" }],
		["<@UBOT> [web] status", { kind: "status" }],
		["<@UBOT> help", { kind: "help" }],
		["<@UBOT>   Help  ", { kind: "help" }],
		["<@UBOT> watch thr:42", { kind: "watch", threadId: "thr:42" }],
		["<@UBOT> watch <https://app.t3.codes/threads/env-1/thread%3Aabc-123>", { kind: "watch", threadId: "thread:abc-123" }],
		["<@UBOT> watch <https://app.t3.codes/threads/env-1/thread%3Aabc|my thread>", { kind: "watch", threadId: "thread:abc" }],
		["<@UBOT> watch https://app.t3.codes/threads/env-1/abc123?x=1", { kind: "watch", threadId: "abc123" }],
	];
	for (const [text, expected] of cases) {
		test(`reads ${JSON.stringify(text)}`, () => {
			expect(parseCommand(text)).toEqual(expected);
		});
	}

	const prompts = [
		"<@UBOT> stop watching the deploy logs and fix the test",
		"<@UBOT> please stop",
		"<@UBOT> stop the deploy",
		"<@UBOT> what is the status of the build?",
		"<@UBOT> help me fix the login",
		"<@UBOT> watch logs",
		"<@UBOT> watch the CI and tell me",
		"<@UBOT> para o deploy",
		"<@UBOT> please",
		"<@UBOT>",
		"<@UBOT> [web]",
		"<@UBOT> mute the alerts in the code",
	];
	for (const text of prompts) {
		test(`treats ${JSON.stringify(text)} as a prompt`, () => {
			expect(parseCommand(text)).toBeUndefined();
		});
	}
});

describe("threadIdFromRef", () => {
	test("reads bare ids and links", () => {
		expect(threadIdFromRef("thr:42")).toBe("thr:42");
		expect(threadIdFromRef("0f9c2a7e-1111")).toBe("0f9c2a7e-1111");
		expect(threadIdFromRef("<https://app.t3.codes/threads/e/a%2Fb%3A1|label>")).toBe("a/b:1");
		expect(threadIdFromRef("https://app.t3.codes/threads/e/x1/")).toBe("x1");
	});
	test("rejects words and broken links", () => {
		expect(threadIdFromRef("logs")).toBeUndefined();
		expect(threadIdFromRef("https://")).toBeUndefined();
		expect(threadIdFromRef("https://host/threads/e/%E0%A4%A")).toBeUndefined();
	});

	test("a command sent through another Slack app keeps working despite the app's footer", () => {
		expect(parseCommand("<@UBOT> unwatch\n*Sent using* <@UCLAUDE>")).toEqual({ kind: "unwatch" });
		expect(parseCommand("<@UBOT> stop watching this thread, please *Sent using* <@UCLAUDE>")).toEqual({ kind: "unwatch" });
		expect(parseCommand("<@UBOT> status\n*Sent using* <@UCLAUDE>")).toEqual({ kind: "status" });
		// The footer alone is not a command, and a real request stays a request.
		expect(parseCommand("<@UBOT> *Sent using* <@UCLAUDE>")).toBeUndefined();
		expect(parseCommand("<@UBOT> stop the deploy and tell me why\n*Sent using* <@UCLAUDE>")).toBeUndefined();
	});
});
