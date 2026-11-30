/**
 * `POST /v1/slack/posts`: an agent (or any holder of a bridge token) posts as the bot, optionally linking the post's
 * Slack thread to the T3 thread that wrote it. This is a new way to make the bot speak, so the request is checked
 * before any Slack call: the channel must be in SLACK_POST_CHANNELS, and the text is converted and split like an
 * answer, never posted raw.
 */

import { defuseBroadcasts, splitForSlack, toSlackMrkdwn } from "./format.ts";
import type { ThreadMode } from "./store.ts";

/** An outbound request the route refused; `status` is the HTTP status to answer with. */
export class OutboundError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export type OutboundPost = {
	channel: string;
	text: string;
	/** The T3 thread to link the post's Slack thread to. */
	taskId?: string;
	/** Post as a reply in this Slack thread instead of top level. */
	threadTs?: string;
	/** How the linked thread forwards replies; SLACK_THREAD_MODE when missing. */
	mode?: ThreadMode;
};

/** Characters per message and most messages one post becomes (a long report goes in the thread, in order). */
const PART_CHARS = 3_500;
const MAX_PARTS = 8;

/** Validates the route's JSON body against the channel allowlist. Throws `OutboundError`. */
export function parseOutbound(body: unknown, allowedChannels: ReadonlySet<string>): OutboundPost {
	if (allowedChannels.size === 0) throw new OutboundError(404, "Posting to Slack is off: SLACK_POST_CHANNELS is empty.");
	if (!body || typeof body !== "object" || Array.isArray(body)) throw new OutboundError(400, "Body must be a JSON object.");
	const input = body as Record<string, unknown>;
	if (typeof input.channel !== "string" || !input.channel.trim()) throw new OutboundError(400, "`channel` is required.");
	const channel = input.channel.trim();
	if (!allowedChannels.has(channel)) throw new OutboundError(403, `Channel ${channel.slice(0, 40)} is not in SLACK_POST_CHANNELS.`);
	if (typeof input.text !== "string" || !input.text.trim()) throw new OutboundError(400, "`text` is required.");
	const post: OutboundPost = { channel, text: input.text };
	if (input.taskId !== undefined) {
		if (typeof input.taskId !== "string" || !input.taskId.trim() || input.taskId.length > 200) {
			throw new OutboundError(400, "`taskId` must be a T3 thread id.");
		}
		post.taskId = input.taskId.trim();
	}
	if (input.threadTs !== undefined) {
		if (typeof input.threadTs !== "string" || !/^\d{1,12}\.\d{1,8}$/.test(input.threadTs)) {
			throw new OutboundError(400, "`threadTs` must be a Slack message ts like 1732990000.123456.");
		}
		post.threadTs = input.threadTs;
	}
	if (input.mode !== undefined) {
		if (input.mode !== "all" && input.mode !== "mentions") throw new OutboundError(400, "`mode` must be all or mentions.");
		if (post.taskId === undefined) throw new OutboundError(400, "`mode` needs `taskId`.");
		post.mode = input.mode;
	}
	return post;
}

/**
 * The messages one outbound text becomes: GitHub Markdown converted to Slack mrkdwn, `@channel`-style broadcasts and
 * user-group mentions defused (an agent should not page a whole channel), split into at most eight parts; a cut text says so.
 */
export function outboundParts(text: string): string[] {
	const converted = defuseBroadcasts(toSlackMrkdwn(text));
	const { parts, truncated } = splitForSlack(converted, { maxChars: PART_CHARS, maxParts: MAX_PARTS });
	if (parts.length === 0) parts.push("(empty)");
	if (truncated) parts[parts.length - 1] += "\n_… cut here: the text was too long for Slack._";
	return parts;
}
