/**
 * Slack Web API client: one method per call the bridge makes. Calls never throw; a network failure comes back as
 * `{ ok: false, error: "request_failed" }`, so a Slack outage or a missing scope can never crash an event handler.
 * Each distinct failure is logged once, without message bodies or tokens.
 */

import type { SlackMessage } from "./slack-content.ts";

export type SlackResult = { ok: boolean; error?: string };

/** `users.info`'s user, reduced to the fields the bridge reads. */
export type SlackUser = { id?: string; name?: string; real_name?: string; profile?: { display_name?: string; real_name?: string } };

/** A downloaded Slack file, or why it could not be downloaded. */
export type SlackDownload = { ok: true; bytes: Uint8Array<ArrayBuffer>; contentType: string } | { ok: false; error: string };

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

	/**
	 * `auth.test`: the bot's own user and bot ids, so its own posts are never treated as requests, and the workspace
	 * URL, from which message links are built.
	 */
	authTest(): Promise<SlackResult & { user_id?: string; bot_id?: string; url?: string }> {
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

	/** `chat.update`: replaces a message the bot posted (its text and blocks). */
	updateMessage(input: { channel: string; ts: string; text: string; blocks?: unknown[] }): Promise<SlackResult> {
		return this.call("chat.update", {
			channel: input.channel,
			ts: input.ts,
			text: input.text,
			...(input.blocks ? { blocks: input.blocks } : {}),
		});
	}

	/** `chat.postEphemeral`: a message only `user` sees. Needs `chat:write`. */
	postEphemeral(input: { channel: string; user: string; text: string; threadTs?: string }): Promise<SlackResult> {
		return this.call("chat.postEphemeral", {
			channel: input.channel,
			user: input.user,
			text: input.text,
			...(input.threadTs ? { thread_ts: input.threadTs } : {}),
		});
	}

	/** `views.publish`: sets a user's App Home tab. Needs the Home tab enabled in the app, no extra scope. */
	viewsPublish(userId: string, view: unknown): Promise<SlackResult> {
		return this.call("views.publish", { user_id: userId, view });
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

	/**
	 * `conversations.replies`: one page of a thread, oldest first (the parent message comes first). Needs the
	 * channel's history scope (`channels:history`, `groups:history`, `im:history`).
	 */
	conversationsReplies(input: {
		channel: string;
		ts: string;
		cursor?: string;
		oldest?: string;
		latest?: string;
		limit?: number;
	}): Promise<SlackResult & { messages?: SlackMessage[]; has_more?: boolean; response_metadata?: { next_cursor?: string } }> {
		return this.call(
			"conversations.replies",
			{
				channel: input.channel,
				ts: input.ts,
				limit: input.limit ?? 200,
				...(input.cursor ? { cursor: input.cursor } : {}),
				...(input.oldest ? { oldest: input.oldest } : {}),
				...(input.latest ? { latest: input.latest } : {}),
			},
			[],
			"form",
		);
	}

	/**
	 * `conversations.history`: one page of a channel's messages, newest first, between `oldest` and `latest` (both
	 * exclusive). Needs the channel's history scope (`channels:history`, `groups:history`) and the bot in the channel.
	 */
	conversationsHistory(input: {
		channel: string;
		cursor?: string;
		oldest?: string;
		latest?: string;
		limit: number;
	}): Promise<SlackResult & { messages?: unknown[]; has_more?: boolean; response_metadata?: { next_cursor?: string } }> {
		return this.call(
			"conversations.history",
			{
				channel: input.channel,
				limit: input.limit,
				...(input.cursor ? { cursor: input.cursor } : {}),
				...(input.oldest ? { oldest: input.oldest } : {}),
				...(input.latest ? { latest: input.latest } : {}),
			},
			[],
			"form",
		);
	}

	/** `users.info`. Needs `users:read`. */
	usersInfo(user: string): Promise<SlackResult & { user?: SlackUser }> {
		return this.call("users.info", { user }, [], "form");
	}

	/** `chat.getPermalink`: the message's web link. Needs no extra scope beyond reading the channel. */
	getPermalink(channel: string, ts: string): Promise<SlackResult & { permalink?: string }> {
		return this.call("chat.getPermalink", { channel, message_ts: ts }, [], "form");
	}

	/**
	 * Downloads a file's `url_private_download` with the bot token (`files:read`). The token is sent only to Slack's
	 * own hosts (or the configured API host, for tests). Without `files:read` Slack answers 200 with an HTML sign-in
	 * page, so a body that is HTML when the file is not, or whose size differs from Slack's, counts as refused.
	 */
	async downloadFile(
		url: string,
		expected: { sizeBytes?: number; mimeType?: string; maxBytes: number },
	): Promise<SlackDownload> {
		if (!this.mayReceiveToken(url)) return this.downloadFailed("not a Slack file URL");
		let response: Response;
		try {
			response = await fetch(url, { headers: { Authorization: `Bearer ${this.botToken}` }, redirect: "follow" });
		} catch {
			return this.downloadFailed("download failed");
		}
		if (!response.ok) return this.downloadFailed(`download failed (HTTP ${response.status})`);
		const contentType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
		const length = Number(response.headers.get("content-length") ?? Number.NaN);
		if (Number.isFinite(length) && length > expected.maxBytes) return this.downloadFailed("file too big");
		const bytes = new Uint8Array(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
		const expectsHtml = (expected.mimeType ?? "").toLowerCase().startsWith("text/html");
		const sizeMismatch = expected.sizeBytes !== undefined && bytes.byteLength !== expected.sizeBytes;
		if ((contentType === "text/html" && !expectsHtml) || sizeMismatch) {
			return this.downloadFailed("Slack refused the download (is the files:read scope granted?)");
		}
		if (bytes.byteLength > expected.maxBytes) return this.downloadFailed("file too big");
		return { ok: true, bytes, contentType };
	}

	private mayReceiveToken(url: string): boolean {
		try {
			const parsed = new URL(url);
			if (parsed.origin === new URL(this.apiUrl).origin) return true;
			const host = parsed.hostname.toLowerCase();
			return parsed.protocol === "https:" && (host === "slack.com" || host.endsWith(".slack.com"));
		} catch {
			return false;
		}
	}

	private downloadFailed(error: string): SlackDownload {
		this.logOnce("files.download", error);
		return { ok: false, error };
	}

	private async call<T extends object>(
		method: string,
		body: Record<string, unknown>,
		quietErrors: string[] = [],
		encoding: "json" | "form" = "json",
	): Promise<SlackResult & T> {
		let result: SlackResult & T;
		try {
			// Read methods (conversations.replies, conversations.history, users.info, chat.getPermalink) do not accept JSON
			// bodies.
			const form = new URLSearchParams();
			if (encoding === "form") for (const [key, value] of Object.entries(body)) form.set(key, String(value));
			const response = await fetch(`${this.apiUrl}/${method}`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${this.botToken}`,
					"Content-Type": encoding === "json" ? "application/json; charset=utf-8" : "application/x-www-form-urlencoded",
				},
				body: encoding === "json" ? JSON.stringify(body) : form.toString(),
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
