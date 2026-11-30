/**
 * Slack Web API client: one method per call the bridge makes. Calls never throw; a network failure comes back as
 * `{ ok: false, error: "request_failed" }`, so a Slack outage or a missing scope can never crash an event handler.
 * Each distinct failure is logged once, without message bodies or tokens.
 */

export type SlackResult = { ok: boolean; error?: string };

/** Errors that mean the app lacks a permission or access, so the caller falls back to older behaviour. */
const PERMISSION_ERRORS = new Set([
	"missing_scope",
	"not_allowed_token_type",
	"no_permission",
	"not_in_channel",
	"channel_not_found",
	"restricted_action",
	"invalid_auth",
	"not_authed",
	"ekm_access_denied",
]);

export function isPermissionError(error: string | undefined): boolean {
	return error !== undefined && PERMISSION_ERRORS.has(error);
}

export class SlackApi {
	private logged = new Set<string>();

	constructor(
		private apiUrl: string,
		private botToken: string,
	) {}

	/** `auth.test`: the bot's own user id, so its own posts are never treated as requests. */
	authTest(): Promise<SlackResult & { user_id?: string; bot_id?: string }> {
		return this.call("auth.test", {});
	}

	/** `chat.postMessage`. `threadTs` puts it in a thread; the returned `ts` identifies the new message. */
	postMessage(input: {
		channel: string;
		threadTs?: string;
		text: string;
		blocks?: unknown[];
	}): Promise<SlackResult & { ts?: string; channel?: string }> {
		return this.call("chat.postMessage", {
			channel: input.channel,
			text: input.text,
			unfurl_links: false,
			...(input.threadTs ? { thread_ts: input.threadTs } : {}),
			...(input.blocks ? { blocks: input.blocks } : {}),
		});
	}

	/** `reactions.add`. Needs `reactions:write`. `already_reacted` counts as success. */
	async addReaction(channel: string, ts: string, name: string): Promise<SlackResult> {
		const result = await this.call("reactions.add", { channel, timestamp: ts, name }, ["already_reacted"]);
		return result.error === "already_reacted" ? { ok: true } : result;
	}

	/** `reactions.remove`. `no_reaction` counts as success. */
	async removeReaction(channel: string, ts: string, name: string): Promise<SlackResult> {
		const result = await this.call("reactions.remove", { channel, timestamp: ts, name }, ["no_reaction"]);
		return result.error === "no_reaction" ? { ok: true } : result;
	}

	private async call<T extends object>(
		method: string,
		body: Record<string, unknown>,
		quietErrors: string[] = [],
	): Promise<SlackResult & T> {
		let result: SlackResult & T;
		try {
			const response = await fetch(`${this.apiUrl}/${method}`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${this.botToken}`,
					"Content-Type": "application/json; charset=utf-8",
				},
				body: JSON.stringify(body),
			});
			result = (await response.json()) as SlackResult & T;
		} catch {
			result = { ok: false, error: "request_failed" } as SlackResult & T;
		}
		if (!result.ok && !quietErrors.includes(result.error ?? "")) this.logOnce(method, result.error);
		return result;
	}

	private logOnce(method: string, error: string | undefined): void {
		const key = `${method}:${error}`;
		if (this.logged.has(key)) return;
		this.logged.add(key);
		console.error(`slack ${method} failed: ${error ?? "unknown error"} (logged once)`);
	}
}
