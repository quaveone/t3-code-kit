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
};

export type Config = {
	port: number;
	publicUrl: string;
	t3McpUrl: string;
	bridgeToken: string;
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
