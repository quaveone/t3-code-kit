/**
 * `GET /v1/slack/history`: an agent (or any holder of a bridge token) reads one page of a channel's top-level
 * messages, so a scheduled job can read alert channels without a Slack token of its own. This is a new way to read
 * Slack, so the request is checked before any Slack call: the channel must be in SLACK_READ_CHANNELS. Read-only: it
 * starts no thread and stores nothing. Message text is never logged.
 */

import { OutboundError } from "./slack-outbound.ts";

export type HistoryQuery = {
	channel: string;
	/** Only messages after this Slack ts (Unix seconds, exclusive). */
	oldest?: string;
	/** Only messages before this Slack ts (Unix seconds, exclusive). */
	latest?: string;
	limit: number;
	/** `nextCursor` of the previous page. */
	cursor?: string;
};

/** A top-level message as the route returns it: only these fields of Slack's message leave the bridge. */
export type HistoryMessage = {
	type?: string;
	subtype?: string;
	ts?: string;
	user?: string;
	bot_id?: string;
	username?: string;
	text?: string;
	/** Passed through as Slack gives them (color, text, fields, footer, ts). */
	attachments?: unknown[];
};

export type HistoryPage = { channel: string; messages: HistoryMessage[]; hasMore: boolean; nextCursor: string | null };

/** Most messages one page returns, which is also the default: the page size Slack recommends as its upper bound. */
export const HISTORY_MAX_LIMIT = 200;

const TS = /^\d{1,12}(\.\d{1,8})?$/;

/** Validates the route's query string against the channel allowlist. Throws `OutboundError` (the route's status). */
export function parseHistoryQuery(params: URLSearchParams, allowedChannels: ReadonlySet<string>): HistoryQuery {
	if (allowedChannels.size === 0) throw new OutboundError(404, "Reading Slack history is off: SLACK_READ_CHANNELS is empty.");
	const channel = params.get("channel")?.trim();
	if (!channel) throw new OutboundError(400, "`channel` is required.");
	if (!allowedChannels.has(channel)) throw new OutboundError(403, `Channel ${channel.slice(0, 40)} is not in SLACK_READ_CHANNELS.`);
	const query: HistoryQuery = { channel, limit: HISTORY_MAX_LIMIT };
	for (const key of ["oldest", "latest"] as const) {
		const value = params.get(key)?.trim();
		if (!value) continue;
		if (!TS.test(value)) throw new OutboundError(400, `\`${key}\` must be Unix seconds or a Slack ts like 1732990000.123456.`);
		query[key] = value;
	}
	const limit = params.get("limit")?.trim();
	if (limit) {
		if (!/^\d+$/.test(limit) || Number(limit) < 1) throw new OutboundError(400, "`limit` must be a whole number from 1 up.");
		query.limit = Math.min(Number(limit), HISTORY_MAX_LIMIT);
	}
	const cursor = params.get("cursor")?.trim();
	if (cursor) {
		if (cursor.length > 500) throw new OutboundError(400, "`cursor` must be the `nextCursor` of the previous page.");
		query.cursor = cursor;
	}
	return query;
}

/**
 * The messages of one `conversations.history` page that the route returns: top-level only (a thread reply that was
 * also sent to the channel is dropped), each reduced to the fields in `HistoryMessage`.
 */
export function historyMessages(messages: unknown[]): HistoryMessage[] {
	const result: HistoryMessage[] = [];
	for (const raw of messages) {
		if (!raw || typeof raw !== "object") continue;
		const message = raw as HistoryMessage & { thread_ts?: string };
		if (message.thread_ts !== undefined && message.thread_ts !== message.ts) continue;
		const kept: HistoryMessage = {};
		for (const key of ["type", "subtype", "ts", "user", "bot_id", "username", "text"] as const) {
			if (typeof message[key] === "string") kept[key] = message[key];
		}
		if (Array.isArray(message.attachments)) kept.attachments = message.attachments;
		result.push(kept);
	}
	return result;
}
