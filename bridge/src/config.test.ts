import { describe, expect, test } from "bun:test";
import { loadConfig } from "./config.ts";

const base = {
	BRIDGE_TOKEN: "x".repeat(32),
	PUBLIC_URL: "https://bridge.example.com/",
	T3_MCP_URL: "https://t3.example.com/mcp",
};

describe("loadConfig", () => {
	test("reads defaults and trims the public URL", () => {
		const config = loadConfig(base);
		expect(config.publicUrl).toBe("https://bridge.example.com");
		expect(config.runtimeMode).toBe("full-access");
		expect(config.slack).toBeUndefined();
		expect(config.modelSelection).toEqual({
			instanceId: "claudeAgent",
			model: "claude-opus-5-5",
			options: { effort: "medium" },
		});
	});
	test("rejects a short bridge token", () => {
		expect(() => loadConfig({ ...base, BRIDGE_TOKEN: "short" })).toThrow("at least 32");
	});
	test("requires every Slack value once one is set", () => {
		expect(() => loadConfig({ ...base, SLACK_BOT_TOKEN: "xoxb" })).toThrow("Slack needs all");
	});
	test("parses allowed Slack users", () => {
		const config = loadConfig({
			...base,
			SLACK_BOT_TOKEN: "xoxb",
			SLACK_SIGNING_SECRET: "s",
			SLACK_ALLOWED_USERS: "U1, U2",
		});
		expect([...(config.slack?.allowedUsers ?? [])]).toEqual(["U1", "U2"]);
	});
	test("reads SLACK_THREAD_MODE, default all", () => {
		const slack = { ...base, SLACK_BOT_TOKEN: "xoxb", SLACK_SIGNING_SECRET: "s", SLACK_ALLOWED_USERS: "U1" };
		expect(loadConfig(slack).slack?.threadMode).toBe("all");
		expect(loadConfig({ ...slack, SLACK_THREAD_MODE: "mentions" }).slack?.threadMode).toBe("mentions");
		expect(() => loadConfig({ ...slack, SLACK_THREAD_MODE: "never" })).toThrow("SLACK_THREAD_MODE");
	});
	test("reads SLACK_CONTEXT_MESSAGES, default 30, 0 turns it off", () => {
		const slack = { ...base, SLACK_BOT_TOKEN: "xoxb", SLACK_SIGNING_SECRET: "s", SLACK_ALLOWED_USERS: "U1" };
		expect(loadConfig(slack).slack?.contextMessages).toBe(30);
		expect(loadConfig({ ...slack, SLACK_CONTEXT_MESSAGES: "0" }).slack?.contextMessages).toBe(0);
		expect(loadConfig({ ...slack, SLACK_CONTEXT_MESSAGES: " 50 " }).slack?.contextMessages).toBe(50);
		expect(() => loadConfig({ ...slack, SLACK_CONTEXT_MESSAGES: "-1" })).toThrow("SLACK_CONTEXT_MESSAGES");
		expect(() => loadConfig({ ...slack, SLACK_CONTEXT_MESSAGES: "lots" })).toThrow("SLACK_CONTEXT_MESSAGES");
	});
	test("reads SLACK_CHANNEL_PROJECTS as channel=project pairs", () => {
		const slack = { ...base, SLACK_BOT_TOKEN: "xoxb", SLACK_SIGNING_SECRET: "s", SLACK_ALLOWED_USERS: "U1" };
		expect(loadConfig(slack).slack?.channelProjects.size).toBe(0);
		const config = loadConfig({ ...slack, SLACK_CHANNEL_PROJECTS: "C01ABC=web, G02DEF=my-api,D03=notes" });
		expect([...(config.slack?.channelProjects ?? [])]).toEqual([
			["C01ABC", "web"],
			["G02DEF", "my-api"],
			["D03", "notes"],
		]);
		expect(() => loadConfig({ ...slack, SLACK_CHANNEL_PROJECTS: "general=web" })).toThrow("SLACK_CHANNEL_PROJECTS");
		expect(() => loadConfig({ ...slack, SLACK_CHANNEL_PROJECTS: "C01ABC=" })).toThrow("SLACK_CHANNEL_PROJECTS");
	});
});
