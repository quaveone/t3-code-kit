import type { SlackApi } from "./slack-api.ts";
import {
	attachmentsText,
	authorOf,
	buildPrompt,
	contextText,
	fileLabel,
	headerLine,
	type PromptParts,
	type SlackFile,
	type SlackMessage,
} from "./slack-content.ts";
import type { T3Attachment, Tasks } from "./tasks.ts";

/** Text files up to this size go inline in the prompt. */
export const INLINE_FILE_MAX_BYTES = 100 * 1024;
/**
 * All inline files of one prompt together. T3 takes at most 120,000 characters per message, shared with the Slack
 * message itself (up to 40,000), context (12,000) and attachments (8,000).
 */
const INLINE_TOTAL_MAX_CHARS = 50_000;
/** Other files up to this size are uploaded to T3. */
export const UPLOAD_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** T3 takes at most 8 attachments per message. */
export const MAX_FILES = 8;
/** Pages of `conversations.replies` read for context (200 messages each). */
const MAX_REPLY_PAGES = 10;
/** Display names are re-read after a day, so renames show up eventually. */
const NAME_TTL_MS = 24 * 60 * 60 * 1000;

const TEXT_MIME = /^(?:text\/|application\/(?:json|xml|yaml|x-yaml|javascript|typescript|x-sh|x-shellscript|sql|toml|x-ndjson|graphql|csv|x-httpd-php|x-python))/i;
const TEXT_FILETYPES = new Set([
	"text", "markdown", "post", "javascript", "typescript", "python", "json", "yaml", "csv", "tsv", "shell", "diff",
	"sql", "xml", "html", "css", "go", "rust", "java", "kotlin", "ruby", "php", "swift", "c", "cpp", "csharp", "log",
	"toml", "dockerfile", "ini", "jsx", "tsx", "scala", "perl", "r", "lua", "elixir", "erlang", "haskell", "clojure",
]);

/** True for files worth reading as text: Slack snippets, `text/*`, common code and data formats. */
export function isTextLike(file: SlackFile): boolean {
	if (file.mode === "snippet") return true;
	if (file.mimetype && TEXT_MIME.test(file.mimetype)) return true;
	return Boolean(file.filetype && TEXT_FILETYPES.has(file.filetype.toLowerCase()));
}

/** UTF-8 text, or undefined for bytes that are not text (invalid UTF-8 or NUL bytes). */
function asText(bytes: Uint8Array<ArrayBuffer>): string | undefined {
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		return text.includes("\u0000") ? undefined : text;
	} catch {
		return undefined;
	}
}

function megabytes(bytes: number): string {
	return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

/** What a mention, DM or reply needs to become a T3 prompt. */
export type InboundRequest = {
	channel: string;
	ts: string;
	/** The Slack thread the message is in (its own ts for a top-level message). */
	threadTs: string;
	/** The triggering message as Slack sent it. */
	message: SlackMessage;
	/** The requester's words, mention and `[project]` removed. For a watch-channel alert, SLACK_ALERT_PROMPT. */
	request: string;
	/** A watch-channel alert's text, sent as a labelled data block before the request. */
	alert?: string;
	/**
	 * Earlier messages to add: `thread` (the whole thread before this message, for a new T3 thread) or `catch-up`
	 * (replies after `afterTs`, skipped while the link was in `mentions` mode).
	 */
	context?: { kind: "thread" } | { kind: "catch-up"; afterTs: string };
	/** The bridge's own user id: its posts and messages that mention it are not caught up on. */
	ownUserId?: string;
};

/**
 * Turns a Slack message into the prompt and attachments sent to T3: who asked (display name and permalink), the
 * thread so far or the replies skipped since the last forwarded one, forwarded messages and attachments, and the
 * message's files. Every Slack call degrades: without a scope the prompt just has less in it.
 */
export class SlackInbound {
	private names = new Map<string, { name: Promise<string>; at: number }>();
	/** Set after `users.info` fails for a missing scope, so ids are used without asking again. */
	private usersUnavailable = false;

	constructor(
		private api: SlackApi,
		private tasks: Tasks,
		private options: { contextMessages: number },
	) {}

	async build(input: InboundRequest): Promise<{ prompt: string; attachments: T3Attachment[] }> {
		const earlier = input.context && this.options.contextMessages > 0 ? await this.earlierMessages(input) : [];
		const ids = [input.message.user, ...earlier.map((message) => message.user)].filter((id): id is string => Boolean(id));
		const [names, permalink, files] = await Promise.all([
			this.userNames(ids),
			this.api.getPermalink(input.channel, input.ts).then((result) => (result.ok ? result.permalink : undefined)),
			this.files(input.message.files ?? []),
		]);
		const context = contextText(earlier, names, {
			maxMessages: this.options.contextMessages,
			parentTs: input.context?.kind === "thread" ? input.threadTs : undefined,
		});
		const parts: PromptParts = {
			header: headerLine({ author: authorOf(input.message, names), channel: input.channel, ts: input.ts, permalink }),
			...(input.alert ? { alert: input.alert } : {}),
			request: input.request,
			...(context && input.context ? { context: { kind: input.context.kind, text: context.text } } : {}),
			attachments: attachmentsText(input.message.attachments),
			inlineFiles: files.inline,
			attached: files.attachments.map((file) => file.name),
			notAttached: files.notAttached,
		};
		return { prompt: buildPrompt(parts), attachments: files.attachments };
	}

	/** Display names for user ids, cached. Falls back to the id when `users:read` is missing or a lookup fails. */
	async userNames(ids: string[]): Promise<Map<string, string>> {
		const unique = [...new Set(ids)].slice(0, 50);
		const entries = await Promise.all(unique.map(async (id) => [id, await this.userName(id)] as const));
		return new Map(entries);
	}

	/** A display name, cached (the lookup in flight too, so two messages from one person ask Slack once). */
	userName(id: string): Promise<string> {
		const cached = this.names.get(id);
		if (cached && Date.now() - cached.at < NAME_TTL_MS) return cached.name;
		if (this.usersUnavailable) return Promise.resolve(id);
		const name = this.lookUpName(id);
		this.names.set(id, { name, at: Date.now() });
		return name;
	}

	private async lookUpName(id: string): Promise<string> {
		const result = await this.api.usersInfo(id);
		if (!result.ok) {
			if (result.error === "missing_scope" || result.error === "not_allowed_token_type") this.usersUnavailable = true;
			// Not cached, so the name shows up once the scope is granted or Slack answers again.
			this.names.delete(id);
			return id;
		}
		const user = result.user;
		return (
			user?.profile?.display_name?.trim() || user?.real_name?.trim() || user?.profile?.real_name?.trim() || user?.name?.trim() || id
		);
	}

	/**
	 * The thread's messages before the triggering one (and after `afterTs` for a catch-up), oldest first. A catch-up
	 * leaves out the bridge's own posts and messages that mention it, which T3 already has or which were commands.
	 */
	private async earlierMessages(input: InboundRequest): Promise<SlackMessage[]> {
		const before = Number(input.ts);
		const after = input.context?.kind === "catch-up" ? Number(input.context.afterTs) : Number.NEGATIVE_INFINITY;
		const messages: SlackMessage[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < MAX_REPLY_PAGES; page++) {
			const result = await this.api.conversationsReplies({
				channel: input.channel,
				ts: input.threadTs,
				cursor,
				...(input.context?.kind === "catch-up" ? { oldest: input.context.afterTs } : {}),
			});
			if (!result.ok) break;
			messages.push(...(result.messages ?? []));
			cursor = result.response_metadata?.next_cursor || undefined;
			if (!result.has_more || !cursor) break;
		}
		const mention = input.ownUserId ? `<@${input.ownUserId}>` : undefined;
		const seen = new Set<string>();
		return messages.filter((message) => {
			const ts = Number(message.ts);
			if (!message.ts || seen.has(message.ts) || !(ts < before) || !(ts > after)) return false;
			seen.add(message.ts);
			if (input.context?.kind !== "catch-up") return true;
			if (input.ownUserId && message.user === input.ownUserId) return false;
			return !(mention && (message.text ?? "").includes(mention));
		});
	}

	/**
	 * Small text files go inline; other files up to 10 MB are uploaded to T3. Anything that cannot be passed is
	 * named with the reason, and the request still goes through.
	 */
	private async files(files: SlackFile[]): Promise<{
		inline: { name: string; text: string }[];
		attachments: T3Attachment[];
		notAttached: { name: string; reason: string }[];
	}> {
		const inline: { name: string; text: string }[] = [];
		const attachments: T3Attachment[] = [];
		const notAttached: { name: string; reason: string }[] = [];
		let inlineChars = 0;
		for (const [index, file] of files.entries()) {
			const name = fileLabel(file);
			if (index >= MAX_FILES) {
				notAttached.push({ name, reason: `more than ${MAX_FILES} files on one message` });
				continue;
			}
			const url = file.url_private_download ?? file.url_private;
			if (!url || file.file_access === "check_file_info") {
				notAttached.push({ name, reason: "Slack did not include a download link" });
				continue;
			}
			const size = file.size;
			if (size !== undefined && size > UPLOAD_FILE_MAX_BYTES) {
				notAttached.push({ name, reason: `${megabytes(size)}, over the ${megabytes(UPLOAD_FILE_MAX_BYTES)} limit` });
				continue;
			}
			const download = await this.api.downloadFile(url, { sizeBytes: size, mimeType: file.mimetype, maxBytes: UPLOAD_FILE_MAX_BYTES });
			if (!download.ok) {
				notAttached.push({ name, reason: download.error });
				continue;
			}
			if (isTextLike(file) && download.bytes.byteLength <= INLINE_FILE_MAX_BYTES) {
				const text = asText(download.bytes);
				if (text !== undefined && inlineChars + text.length <= INLINE_TOTAL_MAX_CHARS) {
					inline.push({ name, text });
					inlineChars += text.length;
					continue;
				}
			}
			try {
				attachments.push(
					await this.tasks.uploadAttachment({
						name,
						mimeType: file.mimetype || download.contentType || "application/octet-stream",
						bytes: download.bytes,
					}),
				);
			} catch (error) {
				console.error(`uploading a Slack file to T3 failed: ${error instanceof Error ? error.message : "unknown error"}`);
				notAttached.push({ name, reason: "upload to T3 failed" });
			}
		}
		return { inline, attachments, notAttached };
	}
}
