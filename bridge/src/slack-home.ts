/**
 * The bridge's App Home tab: the newest Slack threads it linked to T3, with each T3 thread's title and status, the
 * watch mode, and links to both sides. Pure view builders; `SlackBridge` publishes them with `views.publish`.
 */

import type { SlackThreadRow } from "./store.ts";
import type { ThreadSummary } from "./tasks.ts";

/** How many linked threads the Home tab lists. */
export const HOME_THREADS = 20;

export const HOME_NOT_ALLOWED = "You are not allowed to use this bridge. Ask an admin to add your Slack user id to SLACK_ALLOWED_USERS.";

function label(text: string): string {
	return text.replace(/[|<>]/g, " ").replace(/&/g, "&amp;").trim();
}

/** A message's web link, built from the workspace URL `auth.test` returns (`https://acme.slack.com/`). */
export function messageLink(workspaceUrl: string | undefined, channel: string, ts: string): string | undefined {
	if (!workspaceUrl || !/^https:\/\//.test(workspaceUrl) || !/^\d+\.\d+$/.test(ts)) return undefined;
	return `${workspaceUrl.replace(/\/?$/, "/")}archives/${channel}/p${ts.replace(".", "")}`;
}

/**
 * The Home view for an allowed user. `threads` maps T3 thread ids to what one `t3_thread_list` call returned; it is
 * undefined when T3 could not be reached.
 */
export function homeView(input: {
	links: SlackThreadRow[];
	threads: Map<string, ThreadSummary> | undefined;
	workspaceUrl: string | undefined;
}): { type: "home"; blocks: unknown[] } {
	const blocks: unknown[] = [
		{ type: "header", text: { type: "plain_text", text: "T3 threads linked to Slack", emoji: true } },
		{
			type: "context",
			elements: [
				{
					type: "mrkdwn",
					text: `The newest ${HOME_THREADS} Slack threads I linked to T3. Mention me in a channel, or message me here, to start one.`,
				},
			],
		},
	];
	if (!input.threads) {
		blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: "T3 could not be reached, so titles and statuses are missing." }] });
	}
	blocks.push({ type: "divider" });
	if (input.links.length === 0) {
		blocks.push({ type: "section", text: { type: "mrkdwn", text: "No Slack thread is linked to T3 yet." } });
		return { type: "home", blocks };
	}
	for (const link of input.links) {
		const thread = input.threads?.get(link.t3ThreadId);
		const title = label(thread?.title || "") || `T3 thread ${label(link.t3ThreadId)}`;
		const t3 = thread?.link ? `*<${thread.link}|${title}>*` : `*${title}*`;
		const slackLink = messageLink(input.workspaceUrl, link.channel, link.threadTs);
		const where = link.channel.startsWith("D") ? "a direct message" : `<#${link.channel}>`;
		const slack = slackLink ? `<${slackLink}|Slack thread> in ${where}` : `Slack thread in ${where}`;
		const mode = link.mode === "all" ? "all replies" : "mentions only";
		blocks.push({
			type: "section",
			text: { type: "mrkdwn", text: `${t3}\nStatus: ${thread?.status ?? "unknown"} · Watch mode: ${mode}\n${slack}` },
		});
	}
	return { type: "home", blocks };
}

/** The Home view for anyone not in SLACK_ALLOWED_USERS. */
export function notAllowedHomeView(): { type: "home"; blocks: unknown[] } {
	return { type: "home", blocks: [{ type: "section", text: { type: "mrkdwn", text: HOME_NOT_ALLOWED } }] };
}
