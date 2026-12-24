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
	test("reads BRIDGE_AGENT_TOKEN: optional, at least 32 characters, not BRIDGE_TOKEN", () => {
		expect(loadConfig(base).agentToken).toBeUndefined();
		expect(loadConfig({ ...base, BRIDGE_AGENT_TOKEN: "a".repeat(32) }).agentToken).toBe("a".repeat(32));
		expect(() => loadConfig({ ...base, BRIDGE_AGENT_TOKEN: "short" })).toThrow("BRIDGE_AGENT_TOKEN must be at least 32");
		expect(() => loadConfig({ ...base, BRIDGE_AGENT_TOKEN: base.BRIDGE_TOKEN })).toThrow("must differ from BRIDGE_TOKEN");
	});
	test("reads SLACK_POST_CHANNELS, empty by default", () => {
		const slack = { ...base, SLACK_BOT_TOKEN: "xoxb", SLACK_SIGNING_SECRET: "s", SLACK_ALLOWED_USERS: "U1" };
		expect(loadConfig(slack).slack?.postChannels?.size).toBe(0);
		expect([...(loadConfig({ ...slack, SLACK_POST_CHANNELS: "C01, G02" }).slack?.postChannels ?? [])]).toEqual(["C01", "G02"]);
		expect(() => loadConfig({ ...slack, SLACK_POST_CHANNELS: "#general" })).toThrow("SLACK_POST_CHANNELS");
	});

	test("reads SLACK_READ_CHANNELS, empty by default, channels only", () => {
		const slack = { ...base, SLACK_BOT_TOKEN: "xoxb", SLACK_SIGNING_SECRET: "s", SLACK_ALLOWED_USERS: "U1" };
		expect(loadConfig(slack).slack?.readChannels?.size).toBe(0);
		expect([...(loadConfig({ ...slack, SLACK_READ_CHANNELS: "C01, G02" }).slack?.readChannels ?? [])]).toEqual(["C01", "G02"]);
		expect(loadConfig({ ...slack, SLACK_READ_CHANNELS: "C01" }).slack?.postChannels?.size).toBe(0);
		for (const value of ["#alerts", "D0123"]) expect(() => loadConfig({ ...slack, SLACK_READ_CHANNELS: value })).toThrow("SLACK_READ_CHANNELS");
	});
	test("reads SLACK_WATCH_CHANNELS with optional projects", () => {
		const slack = { ...base, SLACK_BOT_TOKEN: "xoxb", SLACK_SIGNING_SECRET: "s", SLACK_ALLOWED_USERS: "U1" };
		expect(loadConfig(slack).slack?.watchChannels?.size).toBe(0);
		const config = loadConfig({ ...slack, SLACK_WATCH_CHANNELS: "C01,C02=web" });
		expect([...(config.slack?.watchChannels ?? [])]).toEqual([
			["C01", undefined],
			["C02", "web"],
		]);
		expect(() => loadConfig({ ...slack, SLACK_WATCH_CHANNELS: "alerts" })).toThrow("SLACK_WATCH_CHANNELS");
		expect(() => loadConfig({ ...slack, SLACK_WATCH_CHANNELS: "C01=" })).toThrow("SLACK_WATCH_CHANNELS");
	});
	test("reads SLACK_ALERT_PROMPT and SLACK_ALERT_DEDUPE_HOURS", () => {
		const slack = { ...base, SLACK_BOT_TOKEN: "xoxb", SLACK_SIGNING_SECRET: "s", SLACK_ALLOWED_USERS: "U1" };
		expect(loadConfig(slack).slack).toMatchObject({
			alertPrompt: "Find the cause and open a fix PR, or say what you need.",
			alertDedupeHours: 24,
		});
		expect(loadConfig({ ...slack, SLACK_ALERT_PROMPT: " Triage it. ", SLACK_ALERT_DEDUPE_HOURS: "0" }).slack).toMatchObject({
			alertPrompt: "Triage it.",
			alertDedupeHours: 0,
		});
		expect(() => loadConfig({ ...slack, SLACK_ALERT_DEDUPE_HOURS: "-1" })).toThrow("SLACK_ALERT_DEDUPE_HOURS");
		expect(() => loadConfig({ ...slack, SLACK_ALERT_DEDUPE_HOURS: "daily" })).toThrow("SLACK_ALERT_DEDUPE_HOURS");
	});
});
