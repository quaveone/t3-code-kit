/**
 * Bridge commands people type to the bot in Slack ("@T3 unwatch"). A message is a command only when its whole text,
 * after mentions, a leading `[project]`, trailing punctuation and polite filler are removed, is one of the known
 * phrases; anything longer is a prompt for T3, so "stop watching the deploy logs and fix the test" still reaches T3.
 */

export type Command =
	| { kind: "watch"; threadId?: string }
	| { kind: "unwatch" }
	| { kind: "stop" }
	| { kind: "status" }
	| { kind: "help" };

const ALIASES: Record<string, Command["kind"]> = {
	unwatch: "unwatch",
	"stop watching": "unwatch",
	mute: "unwatch",
	"para de acompanhar": "unwatch",
	"pare de acompanhar": "unwatch",
	watch: "watch",
	"resume watching": "watch",
	unmute: "watch",
	acompanhe: "watch",
	acompanhar: "watch",
	stop: "stop",
	interrupt: "stop",
	cancel: "stop",
	pare: "stop",
	para: "stop",
	status: "status",
	help: "help",
};

/** Filler allowed after a command, so "stop watching this thread, please!" is still `unwatch`. */
const TRAILING_FILLER = ["this thread", "essa thread", "please", "por favor"];

export const HELP_TEXT = [
	"Commands (mention me with one of these):",
	"• `unwatch` (or `mute`, `stop watching`): forward only replies that mention me.",
	"• `watch` (or `unmute`, `resume watching`): forward every reply in this thread.",
	"• `watch <T3 thread link or id>`: link this Slack thread to an existing T3 thread.",
	"• `stop` (or `interrupt`, `cancel`): stop the T3 run, like its Stop button.",
	"• `status`: the T3 thread's title, status, link and the watch mode.",
	"• `help`: this list.",
	"A 🔇 reaction on one of my messages also mutes the thread; removing it unmutes.",
	"In a direct message to me, no mention is needed.",
	"Anything else you write to me goes to T3.",
].join("\n");

/**
 * Parses a mention: "<@BOT> [project] message". A leading `[name]` picks the project;
 * otherwise DEFAULT_PROJECT is used.
 */
export function parseMention(text: string): { project?: string; message: string } {
	const withoutMentions = text.replace(/<@[A-Z0-9]+>/g, "").trim();
	const match = withoutMentions.match(/^\[([^\]]+)\]\s*([\s\S]*)$/);
	if (match) return { project: match[1]?.trim(), message: (match[2] ?? "").trim() };
	return { message: withoutMentions };
}

/**
 * The footer some Slack apps add to a message a person sends through them ("*Sent using* <@app>"). `parseMention`
 * has already removed the app mention, so only the words are left at the end of the text.
 */
const APP_FOOTER = /\s*[*_]*sent using[*_]*\s*$/i;

/** Returns the command a message holds, or undefined when it is a prompt for T3. */
export function parseCommand(text: string): Command | undefined {
	const body = stripTrailing(parseMention(text).message.replace(APP_FOOTER, ""));
	if (!body) return undefined;
	const kind = ALIASES[body.toLowerCase().replace(/\s+/g, " ")];
	if (kind === "watch") return { kind: "watch" };
	if (kind) return { kind } as Command;
	// Slack wraps links as `<url|label>`, and the label may contain spaces.
	const target = body.match(/^(?:watch|acompanhe|acompanhar)\s+(<[^<>]+>|\S+)$/i)?.[1];
	if (!target) return undefined;
	const threadId = threadIdFromRef(target);
	return threadId ? { kind: "watch", threadId } : undefined;
}

/** Removes trailing punctuation and filler words, repeatedly, keeping the original case. */
function stripTrailing(text: string): string {
	let current = text.trim();
	for (let changed = true; changed; ) {
		changed = false;
		const withoutPunctuation = current.replace(/[\s.!?,;:…]+$/u, "");
		if (withoutPunctuation !== current) {
			current = withoutPunctuation;
			changed = true;
		}
		const lower = current.toLowerCase();
		for (const filler of TRAILING_FILLER) {
			if (lower === filler) continue;
			if (lower.endsWith(filler) && /\s|[,;]/.test(lower.charAt(lower.length - filler.length - 1))) {
				current = current.slice(0, current.length - filler.length).trim();
				changed = true;
				break;
			}
		}
	}
	return current;
}

/**
 * Reads a T3 thread id from a bare id or a T3 link (`https://<host>/threads/<environmentId>/<encoded id>`, possibly
 * wrapped by Slack as `<url|label>`). The id is the link's last path segment, URL-decoded. A bare word that does not
 * look like an id (no digit or `:`) is not one, so "watch logs" stays a prompt.
 */
export function threadIdFromRef(ref: string): string | undefined {
	const unwrapped = ref.replace(/^<([^|>]+)(?:\|[^>]*)?>$/, "$1").replace(/&amp;/g, "&").trim();
	if (/^https?:\/\//i.test(unwrapped)) {
		let url: URL;
		try {
			url = new URL(unwrapped);
		} catch {
			return undefined;
		}
		const segment = url.pathname.split("/").filter(Boolean).at(-1);
		if (!segment) return undefined;
		try {
			return decodeURIComponent(segment);
		} catch {
			return undefined;
		}
	}
	if (/^[\w:.-]{6,200}$/.test(unwrapped) && /[\d:]/.test(unwrapped)) return unwrapped;
	return undefined;
}
