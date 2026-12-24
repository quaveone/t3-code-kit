/** Environment-only configuration. Invalid or missing required values fail at start. */
export type SlackConfig = {
	apiUrl: string;
	botToken: string;
	signingSecret: string;
	allowedUsers: Set<string>;
	/** Bot ids (B...) of Slack apps and incoming webhooks whose mentions of this bot are served. */
	allowedBots: Set<string>;
	/** SLACK_THREAD_MODE: how a newly linked Slack thread forwards replies (`all` or `mentions`). */
	threadMode: "all" | "mentions";
	/**
	 * SLACK_CONTEXT_MESSAGES: how many earlier Slack messages go into a prompt as context (the thread so far on a first
	 * mention, the replies skipped since the last forwarded one on a later mention). 0 turns context off.
	 */
	contextMessages: number;
	/** SLACK_CHANNEL_PROJECTS: the T3 project a channel uses when a message names none (`[project]`). */
	channelProjects: Map<string, string>;
	/**
	 * SLACK_POST_CHANNELS: channels `POST /v1/slack/posts` may post in. Empty (the default) disables the route.
	 * Optional so older test fixtures keep compiling; `loadConfig` always sets it.
	 */
	postChannels?: Set<string>;
	/**
	 * SLACK_READ_CHANNELS: channels `GET /v1/slack/history` may read. Empty (the default) disables the route.
	 * Optional for the same reason as `postChannels`.
	 */
	readChannels?: Set<string>;
	/**
	 * SLACK_WATCH_CHANNELS: alert channels where every top-level message from an allowed bot or user starts a T3
	 * thread without a mention, with the channel's project when one is given (`C123=project`).
	 */
	watchChannels?: Map<string, string | undefined>;
	/** SLACK_ALERT_PROMPT: what T3 is asked to do with an alert from a watch channel. */
	alertPrompt?: string;
	/** SLACK_ALERT_DEDUPE_HOURS: a repeat of an alert first handled this recently starts no new thread. 0 turns it off. */
	alertDedupeHours?: number;
};

export const DEFAULT_ALERT_PROMPT = "Find the cause and open a fix PR, or say what you need.";

export type Config = {
	port: number;
	publicUrl: string;
	t3McpUrl: string;
	bridgeToken: string;
	/**
	 * BRIDGE_AGENT_TOKEN: a second bearer token accepted only by `POST /v1/slack/posts`, `GET /v1/slack/alerts` and
	 * `GET /v1/slack/history`, so an agent inside T3 can report to Slack and read the allowed channels without the
	 * token that starts tasks or resets the sign-in.
	 */
	agentToken: string | undefined;
	statePath: string;
	defaultProject: string | undefined;
	defaultBaseRef: string;
	reposRoot: string;
	modelSelection: { instanceId: string; model: string; options: Record<string, string> };
	runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
	waitTimeoutMs: number;
	slack: SlackConfig | undefined;
};

const RUNTIME_MODES = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const;

function required(env: Record<string, string | undefined>, key: string): string {
	const value = env[key]?.trim();
	if (!value) throw new Error(`${key} is required`);
	return value;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
	const bridgeToken = required(env, "BRIDGE_TOKEN");
	if (bridgeToken.length < 32) throw new Error("BRIDGE_TOKEN must be at least 32 characters");
	const runtimeMode = (env.T3_RUNTIME_MODE ?? "full-access") as Config["runtimeMode"];
	if (!RUNTIME_MODES.includes(runtimeMode)) throw new Error(`T3_RUNTIME_MODE must be one of ${RUNTIME_MODES.join(", ")}`);

	const threadMode = (env.SLACK_THREAD_MODE?.trim() || "all") as SlackConfig["threadMode"];
	if (threadMode !== "all" && threadMode !== "mentions") throw new Error("SLACK_THREAD_MODE must be all or mentions");

	const contextMessages = Number(env.SLACK_CONTEXT_MESSAGES?.trim() || 30);
	if (!Number.isInteger(contextMessages) || contextMessages < 0 || contextMessages > 1000) {
		throw new Error("SLACK_CONTEXT_MESSAGES must be a whole number from 0 to 1000");
	}
	const channelProjects = parseChannelProjects(env.SLACK_CHANNEL_PROJECTS ?? "");
	const postChannels = parseChannelIds(env.SLACK_POST_CHANNELS ?? "", "SLACK_POST_CHANNELS", "CGD");
	const readChannels = parseChannelIds(env.SLACK_READ_CHANNELS ?? "", "SLACK_READ_CHANNELS", "CG");
	const watchChannels = parseWatchChannels(env.SLACK_WATCH_CHANNELS ?? "");
	const alertPrompt = env.SLACK_ALERT_PROMPT?.trim() || DEFAULT_ALERT_PROMPT;
	if (alertPrompt.length > 4000) throw new Error("SLACK_ALERT_PROMPT must be at most 4000 characters");
	const alertDedupeHours = Number(env.SLACK_ALERT_DEDUPE_HOURS?.trim() || 24);
	if (!Number.isFinite(alertDedupeHours) || alertDedupeHours < 0 || alertDedupeHours > 24 * 30) {
		throw new Error("SLACK_ALERT_DEDUPE_HOURS must be a number of hours from 0 to 720");
	}
	const agentToken = env.BRIDGE_AGENT_TOKEN?.trim() || undefined;
	if (agentToken !== undefined && agentToken.length < 32) throw new Error("BRIDGE_AGENT_TOKEN must be at least 32 characters");
	if (agentToken !== undefined && agentToken === bridgeToken) throw new Error("BRIDGE_AGENT_TOKEN must differ from BRIDGE_TOKEN");

	const slackKeys = ["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET", "SLACK_ALLOWED_USERS"];
	const slackSet = slackKeys.filter((key) => env[key]?.trim());
	if (slackSet.length > 0 && slackSet.length < slackKeys.length) {
		throw new Error(`Slack needs all of ${slackKeys.join(", ")}`);
	}

	return {
		port: Number(env.PORT ?? 8787),
		publicUrl: required(env, "PUBLIC_URL").replace(/\/$/, ""),
		t3McpUrl: required(env, "T3_MCP_URL"),
		bridgeToken,
		agentToken,
		statePath: env.STATE_PATH ?? "/data/bridge.sqlite",
		defaultProject: env.DEFAULT_PROJECT?.trim() || undefined,
		defaultBaseRef: env.DEFAULT_BASE_REF?.trim() || "main",
		reposRoot: (env.T3_REPOS_ROOT?.trim() || "/data/home/repos").replace(/\/$/, ""),
		modelSelection: {
			instanceId: env.T3_PROVIDER_INSTANCE?.trim() || "claudeAgent",
			model: env.T3_MODEL?.trim() || "claude-opus-5-5",
			options: { effort: env.T3_MODEL_EFFORT?.trim() || "medium" },
		},
		runtimeMode,
		waitTimeoutMs: Number(env.WAIT_TIMEOUT_MS ?? 2 * 60 * 60 * 1000),
		slack:
			slackSet.length === slackKeys.length
				? {
						apiUrl: (env.SLACK_API_URL?.trim() || "https://slack.com/api").replace(/\/$/, ""),
						botToken: required(env, "SLACK_BOT_TOKEN"),
						signingSecret: required(env, "SLACK_SIGNING_SECRET"),
						allowedUsers: new Set(required(env, "SLACK_ALLOWED_USERS").split(/[\s,]+/).filter(Boolean)),
						allowedBots: new Set((env.SLACK_ALLOWED_BOTS ?? "").split(/[\s,]+/).filter(Boolean)),
						threadMode,
						contextMessages,
						channelProjects,
						postChannels,
						readChannels,
						watchChannels,
						alertPrompt,
						alertDedupeHours,
					}
				: undefined,
	};
}

/** Parses `C123=web,C456=api` (commas or whitespace between entries). */
function parseChannelProjects(value: string): Map<string, string> {
	const map = new Map<string, string>();
	for (const entry of value.split(/[\s,]+/).filter(Boolean)) {
		const match = entry.match(/^([CGD][A-Z0-9]+)=(.+)$/);
		if (!match?.[1] || !match[2]) {
			throw new Error(`SLACK_CHANNEL_PROJECTS entries must look like C0123456789=project, got "${entry}"`);
		}
		map.set(match[1], match[2]);
	}
	return map;
}

/**
 * Parses `C123,G456` (commas or whitespace between ids) for the variable `key`. `kinds` are the first letters an id
 * may have: C and G are channels, D is a direct message.
 */
function parseChannelIds(value: string, key: string, kinds: string): Set<string> {
	const channels = new Set<string>();
	for (const entry of value.split(/[\s,]+/).filter(Boolean)) {
		if (!new RegExp(`^[${kinds}][A-Z0-9]+$`).test(entry)) throw new Error(`${key} entries must be channel ids like C0123456789, got "${entry}"`);
		channels.add(entry);
	}
	return channels;
}

/** Parses `C123,C456=web`: a channel id, optionally with the project its alerts go to. */
function parseWatchChannels(value: string): Map<string, string | undefined> {
	const map = new Map<string, string | undefined>();
	for (const entry of value.split(/[\s,]+/).filter(Boolean)) {
		const match = entry.match(/^([CG][A-Z0-9]+)(?:=(.+))?$/);
		if (!match?.[1]) throw new Error(`SLACK_WATCH_CHANNELS entries must look like C0123456789 or C0123456789=project, got "${entry}"`);
		map.set(match[1], match[2]);
	}
	return map;
}
