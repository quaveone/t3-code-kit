import { createHmac, timingSafeEqual } from "node:crypto";
import { alertFingerprint, alertSample } from "./alerts.ts";
import { type Command, HELP_TEXT, parseCommand, parseMention } from "./commands.ts";
import { DEFAULT_ALERT_PROMPT, type SlackConfig } from "./config.ts";
import { isPermissionError, SlackApi } from "./slack-api.ts";
import { attachmentsText, decodeSlackText, type SlackAttachment, type SlackFile } from "./slack-content.ts";
import { HOME_THREADS, homeView, messageLink, notAllowedHomeView } from "./slack-home.ts";
import { type InboundRequest, SlackInbound } from "./slack-inbound.ts";
import { type HistoryPage, type HistoryQuery, historyMessages } from "./slack-history.ts";
import { OutboundError, type OutboundPost, outboundParts } from "./slack-outbound.ts";
import { type BlockActionsPayload, SlackQuestions } from "./slack-questions.ts";
import type { AlertRow, Store, ThreadMode, WaitMessage } from "./store.ts";
import { type Tasks, UserError } from "./tasks.ts";
import { Waiter, type WaiterOptions } from "./waiter.ts";

export { parseMention };

/** Slack reaction names the bridge uses. */
export const REACTIONS = { working: "eyes", done: "white_check_mark", failed: "x", mute: "mute", repeat: "repeat" } as const;

/** Verifies Slack's v0 request signature and rejects requests older than 5 minutes. */
export function verifySlackSignature(
	signingSecret: string,
	timestamp: string | null,
	signature: string | null,
	body: string,
	nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
	if (!timestamp || !signature) return false;
	const ts = Number(timestamp);
	if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > 300) return false;
	const expected = `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
	const a = Buffer.from(expected);
	const b = Buffer.from(signature);
	return a.length === b.length && timingSafeEqual(a, b);
}

type SlackEvent = {
	type: string;
	user?: string;
	bot_id?: string;
	subtype?: string;
	text?: string;
	channel?: string;
	/** `im` for a direct message to the bot. */
	channel_type?: string;
	ts?: string;
	thread_ts?: string;
	username?: string;
	bot_profile?: { name?: string };
	files?: SlackFile[];
	attachments?: SlackAttachment[];
	/** reaction_added / reaction_removed */
	reaction?: string;
	item?: { type?: string; channel?: string; ts?: string };
	/** app_home_opened: `home` or `messages`. */
	tab?: string;
};

/**
 * Subtypes that are still a person's ordinary message: a reply also sent to the channel, and a message with files.
 */
const PLAIN_SUBTYPES = new Set(["thread_broadcast", "file_share"]);

/** Subtypes a watch-channel alert can have: a person's message, a file, or a bot or webhook post. */
const ALERT_SUBTYPES = new Set(["file_share", "bot_message"]);

/** How an accepted message reached the bridge. */
type Trigger = {
	/** The message mentions the bot (or is a DM), so it may be a bridge command. */
	commands: boolean;
	/** The message is a mention, so a link in `mentions` mode catches T3 up on the replies it skipped. */
	mention: boolean;
	/** A direct message to the bot: no mention needed, and its threads always forward every reply. */
	dm: boolean;
	/**
	 * Started by a bot or webhook (`watch: false`, the allowed-bot mention flow) or by any allowed message in a watch
	 * channel (`watch: true`): the alert ledger decides whether it starts a thread. A watch alert's text is data and
	 * the request is SLACK_ALERT_PROMPT; `project` is the watch channel's project.
	 */
	alert?: { watch: boolean; project?: string };
};

/** A direct message to the bot. DM channel ids start with D; `message.im` events also say `channel_type: "im"`. */
function isDirectMessage(event: SlackEvent): boolean {
	return event.channel_type === "im" || Boolean(event.channel?.startsWith("D"));
}

export class SlackBridge {
	readonly api: SlackApi;
	readonly waiter: Waiter;
	readonly inbound: SlackInbound;
	readonly questions: SlackQuestions;
	private authInfo: Promise<{ user_id?: string; bot_id?: string; url?: string }> | undefined;
	/** Set after reactions.add fails for a missing scope, so status falls back to text without retrying each time. */
	private reactionsUnavailable = false;
	/** Set once DMs were ignored for an unknown own user id, so that is logged once. */
	private dmsIgnoredLogged = false;

	constructor(
		private config: SlackConfig,
		private store: Store,
		private tasks: Tasks,
		options: Partial<WaiterOptions> & { answerPollMs?: number; answerPollMaxMs?: number } = {},
	) {
		this.api = new SlackApi(config.apiUrl, config.botToken);
		this.inbound = new SlackInbound(this.api, tasks, { contextMessages: config.contextMessages });
		this.questions = new SlackQuestions({
			api: this.api,
			store,
			tasks,
			allowedUsers: config.allowedUsers,
			post: (channel, threadTs, text, blocks) => this.post(channel, threadTs, text, blocks),
			watch: (input) => this.waiter.watch(input),
			...(options.answerPollMs !== undefined ? { answerPollMs: options.answerPollMs } : {}),
			...(options.answerPollMaxMs !== undefined ? { answerPollMaxMs: options.answerPollMaxMs } : {}),
		});
		const { answerPollMs: _poll, answerPollMaxMs: _pollMax, ...waiterOptions } = options;
		this.waiter = new Waiter(
			store,
			tasks,
			{
				post: (channel, threadTs, text) => this.post(channel, threadTs, text),
				finish: (message, ok) => this.finish(message, ok),
				questions: (input) => this.questions.postPending(input),
				hasUnpostedQuestions: (taskId) => this.questions.hasUnposted(taskId),
			},
			{ waitTimeoutMs: 2 * 60 * 60 * 1000, ...waiterOptions },
		);
	}

	/**
	 * Resumes the answer waits a previous bridge process left in SQLite, and frees the T3 questions it left half posted
	 * or half answered. Call once at boot.
	 */
	resumeWaits(): number {
		const reopened = this.questions.recover();
		if (reopened > 0) console.log(`reopened ${reopened} Slack question(s) left answering`);
		return this.waiter.resume();
	}

	async handle(request: Request): Promise<Response> {
		const body = await request.text();
		const ok = verifySlackSignature(
			this.config.signingSecret,
			request.headers.get("x-slack-request-timestamp"),
			request.headers.get("x-slack-signature"),
			body,
		);
		if (!ok) return new Response("invalid signature", { status: 401 });
		const payload = JSON.parse(body) as {
			type: string;
			challenge?: string;
			event_id?: string;
			event?: SlackEvent;
		};
		if (payload.type === "url_verification") return Response.json({ challenge: payload.challenge });
		if (payload.type !== "event_callback" || !payload.event) return new Response("ignored");
		if (payload.event_id && !this.store.firstSeen(payload.event_id)) return new Response("duplicate");
		// Ack within Slack's 3-second window; the work continues in the background.
		void this.onEvent(payload.event).catch((error) => console.error("slack event failed", error));
		return new Response("ok");
	}

	/**
	 * Slack interactivity (`POST /slack/interactions`): a form-encoded `payload=` with JSON, signed like events. Only
	 * answer buttons are handled. Acknowledged at once; the click is handled in the background.
	 */
	async handleInteraction(request: Request): Promise<Response> {
		const body = await request.text();
		const ok = verifySlackSignature(
			this.config.signingSecret,
			request.headers.get("x-slack-request-timestamp"),
			request.headers.get("x-slack-signature"),
			body,
		);
		if (!ok) return new Response("invalid signature", { status: 401 });
		let payload: BlockActionsPayload;
		try {
			payload = JSON.parse(new URLSearchParams(body).get("payload") ?? "") as BlockActionsPayload;
		} catch {
			return new Response("bad payload", { status: 400 });
		}
		if (payload?.type === "block_actions") {
			void this.questions.onAction(payload).catch((error) => console.error("slack interaction failed", error));
		}
		return new Response(null, { status: 200 });
	}

	/** auth.test, once: the bot's user id and bot id (to skip its own posts) and the workspace URL. */
	private auth(): Promise<{ user_id?: string; bot_id?: string; url?: string }> {
		this.authInfo ??= this.api.authTest().then((result) => {
			// A failed call is not cached, so a later event asks again.
			if (!result.ok) this.authInfo = undefined;
			return result.ok ? { user_id: result.user_id, bot_id: result.bot_id, url: result.url } : {};
		});
		return this.authInfo;
	}

	/** The bridge's own bot user id, from auth.test, so its own posts are never treated as requests. */
	private async ownUserId(): Promise<string | undefined> {
		return (await this.auth()).user_id;
	}

	/**
	 * A mention posted by an allowed bot or incoming webhook. Webhook posts have no `user` and arrive as a
	 * `bot_message`, sometimes also as an `app_mention`, so the channel and ts pick the single copy to act on.
	 */
	private async isAllowedBotMention(event: SlackEvent): Promise<boolean> {
		if (event.user || !event.bot_id || !event.channel || !event.ts) return false;
		if (!this.config.allowedBots.has(event.bot_id)) return false;
		if (event.type !== "app_mention" && event.subtype !== "bot_message") return false;
		const ownUserId = await this.ownUserId();
		if (!ownUserId || !(event.text ?? "").includes(`<@${ownUserId}>`)) return false;
		return this.store.firstSeen(`bot-mention-${event.channel}-${event.ts}`);
	}

	/**
	 * A top-level message in a watch channel (SLACK_WATCH_CHANNELS) from an allowed bot or user, not posted by the
	 * bridge itself. A message that mentions the bot is left to the mention flows, so a webhook that mentions the
	 * bot in a watch channel still starts exactly one thread. Only the `message` copy is used.
	 */
	private async isWatchAlert(event: SlackEvent): Promise<boolean> {
		const watchChannels = this.config.watchChannels;
		if (!watchChannels?.size || event.type !== "message" || !event.channel || !event.ts) return false;
		if (!watchChannels.has(event.channel)) return false;
		if (event.subtype && !ALERT_SUBTYPES.has(event.subtype)) return false;
		if (event.thread_ts && event.thread_ts !== event.ts) return false;
		const auth = await this.auth();
		if (!auth.user_id) return false;
		if (event.user === auth.user_id || (auth.bot_id && event.bot_id === auth.bot_id)) return false;
		const fromBot = !event.user && Boolean(event.bot_id && this.config.allowedBots.has(event.bot_id));
		const fromUser = Boolean(event.user && this.config.allowedUsers.has(event.user));
		if (!fromBot && !fromUser) return false;
		if ((event.text ?? "").includes(`<@${auth.user_id}>`)) return false;
		return this.store.firstSeen(`watch-${event.channel}-${event.ts}`);
	}

	private async onEvent(event: SlackEvent): Promise<void> {
		if (event.type === "app_home_opened") {
			await this.onHomeOpened(event);
			return;
		}
		if (event.type === "reaction_added" || event.type === "reaction_removed") {
			await this.onReaction(event);
			return;
		}
		// A message the bridge posted itself is never a request, whatever auth.test said about its own ids.
		if (event.channel && event.ts && this.store.threadOfBotPost(event.channel, event.ts)) return;
		if (await this.isWatchAlert(event)) {
			await this.run(event, {
				commands: false,
				mention: false,
				dm: false,
				alert: { watch: true, project: this.config.watchChannels?.get(event.channel as string) },
			});
			return;
		}
		if (await this.isAllowedBotMention(event)) {
			// Bots and webhooks cannot run bridge commands; their text is always a prompt.
			await this.run(event, { commands: false, mention: true, dm: false, alert: { watch: false } });
			return;
		}
		// Messages a person sends through another app carry a bot_id too, so only the bridge's own
		// user and edits, joins and other subtypes are skipped. SLACK_ALLOWED_USERS still gates requests.
		if ((event.subtype && !PLAIN_SUBTYPES.has(event.subtype)) || !event.user || !event.channel || !event.ts) return;
		const ownUserId = await this.ownUserId();
		if (ownUserId && event.user === ownUserId) return;
		if (isDirectMessage(event)) {
			// Without its own user id the bridge cannot tell its DM posts from the person's, and answering its own
			// refusal would loop, so DMs wait until auth.test works.
			if (!ownUserId) {
				if (!this.dmsIgnoredLogged) console.error("ignoring Slack direct messages: auth.test did not return the bot's user id");
				this.dmsIgnoredLogged = true;
				return;
			}
			await this.onDirectMessage(event);
			return;
		}
		const threadTs = event.thread_ts ?? event.ts;
		const link = this.store.slackThread(event.channel, threadTs);
		const isMention = event.type === "app_mention";
		// Plain messages count only as replies inside threads the bridge owns. A mention also arrives as a
		// `message` event; that copy is skipped so the app_mention handler is the only one that acts on it.
		const isThreadReply = Boolean(event.thread_ts) && event.thread_ts !== event.ts;
		// Only a mention of this bot marks the message-event copy; other mentions (for example the "Sent
		// using <@app>" footer some clients add) are ordinary text.
		const mentionsBot = ownUserId ? (event.text ?? "").includes(`<@${ownUserId}>`) : /<@[A-Z0-9]+>/.test(event.text ?? "");
		// In `mentions` mode a plain reply is talk between people; only a mention reaches T3.
		if (!isMention && (!link || link.mode !== "all" || !isThreadReply || mentionsBot)) return;
		if (!this.config.allowedUsers.has(event.user)) {
			if (isMention) await this.post(event.channel, threadTs, "You are not allowed to use this bridge.");
			return;
		}
		await this.run(event, { commands: isMention, mention: isMention, dm: false });
	}

	/**
	 * A direct message needs no mention: a top-level DM starts a T3 thread (answered in a thread under it) and a
	 * reply in that thread continues it. Slack sends no app_mention in a DM, and any that did arrive is skipped, so
	 * the `message.im` copy is the only one acted on.
	 */
	private async onDirectMessage(event: SlackEvent): Promise<void> {
		if (event.type !== "message") return;
		const threadTs = event.thread_ts ?? (event.ts as string);
		if (!this.config.allowedUsers.has(event.user as string)) {
			await this.post(event.channel as string, threadTs, "You are not allowed to use this bridge.");
			return;
		}
		await this.run(event, { commands: true, mention: false, dm: true });
	}

	/**
	 * Publishes the App Home tab: the newest linked Slack threads with their T3 title and status (one `t3_thread_list`
	 * call), watch mode and links. Anyone not in SLACK_ALLOWED_USERS sees a short "not allowed" view.
	 */
	private async onHomeOpened(event: SlackEvent): Promise<void> {
		if (!event.user || (event.tab && event.tab !== "home")) return;
		if (!this.config.allowedUsers.has(event.user)) {
			await this.api.viewsPublish(event.user, notAllowedHomeView());
			return;
		}
		const links = this.store.recentSlackThreads(HOME_THREADS);
		let threads: Map<string, Awaited<ReturnType<Tasks["listThreads"]>>[number]> | undefined = new Map();
		if (links.length > 0) {
			try {
				threads = new Map((await this.tasks.listThreads()).map((thread) => [thread.threadId, thread]));
			} catch (error) {
				console.error("listing T3 threads for the App Home failed", error instanceof Error ? error.message : error);
				threads = undefined;
			}
		}
		const auth = await this.auth();
		await this.api.viewsPublish(event.user, homeView({ links, threads, workspaceUrl: auth.url }));
	}

	/**
	 * A 🔇 reaction by an allowed user on one of the bridge's posts mutes the linked thread (`mentions`); removing it
	 * unmutes (`all`). Reaction events name only the reacted message, so the bridge's recorded posts give the thread.
	 */
	private async onReaction(event: SlackEvent): Promise<void> {
		const channel = event.item?.channel;
		const ts = event.item?.ts;
		if (event.reaction !== REACTIONS.mute || !event.user || !channel || !ts) return;
		// A DM thread always forwards every reply, so muting does not apply there.
		if (channel.startsWith("D")) return;
		if (!this.config.allowedUsers.has(event.user)) return;
		const threadTs = this.store.threadOfBotPost(channel, ts);
		if (!threadTs || !this.store.slackThread(channel, threadTs)) return;
		const mode: ThreadMode = event.type === "reaction_added" ? "mentions" : "all";
		const previous = this.store.setThreadMode(channel, threadTs, mode);
		if (previous === mode) return;
		await this.post(
			channel,
			threadTs,
			mode === "mentions"
				? "Muted by 🔇. I will forward only replies that mention me."
				: "Unmuted. I will forward every reply in this thread to T3.",
		);
	}

	/**
	 * Starts or continues the T3 thread for an event that already passed the access checks. The prompt carries who
	 * asked, Slack context (the thread so far for a new T3 thread, skipped replies for a muted one), forwarded
	 * messages and files; see `SlackInbound`.
	 */
	private async run(event: SlackEvent, trigger: Trigger): Promise<void> {
		const channel = event.channel as string;
		const ts = event.ts as string;
		const threadTs = event.thread_ts ?? ts;
		const command = trigger.commands ? parseCommand(event.text ?? "") : undefined;
		if (command) {
			await this.command(command, channel, threadTs, trigger.dm);
			return;
		}
		const link = this.store.slackThread(channel, threadTs);
		const parsed = parseMention(event.text ?? "");
		const alert = trigger.alert;
		// A watch-channel alert keeps its whole text: a leading `[FIRING]` is part of the alert, not a project.
		const words = alert?.watch ? decodeSlackText((event.text ?? "").trim()) : decodeSlackText(parsed.message);
		// A watch-channel alert's words are data; what T3 is asked to do is SLACK_ALERT_PROMPT.
		const request = alert?.watch ? (this.config.alertPrompt ?? DEFAULT_ALERT_PROMPT) : words;
		const hasData = Boolean(event.files?.length || event.attachments?.length);
		if (!words && !hasData) {
			if (alert?.watch) return;
			const usage = trigger.dm
				? "Tell me what to do, optionally starting with `[project]`. Reply in the thread to continue."
				: "Usage: `@T3 [project] what to do`. Reply in the thread to continue.";
			await this.post(channel, threadTs, usage);
			return;
		}
		// `[project]` in the message wins, then the channel's SLACK_CHANNEL_PROJECTS entry, then DEFAULT_PROJECT.
		const project = (alert?.watch ? alert.project : parsed.project) ?? this.config.channelProjects.get(channel);
		const ownUserId = await this.ownUserId();
		const inbound: InboundRequest = {
			channel,
			ts,
			threadTs,
			message: event,
			request,
			ownUserId,
			...(alert?.watch && words ? { alert: words } : {}),
		};
		/** An alert's ledger claim until its T3 thread is recorded; a failed start drops it. */
		let claimed: string | undefined;
		try {
			if (link) {
				// Replies skipped while the link forwarded only mentions reach T3 as context with the next mention.
				const catchUp = trigger.mention && !trigger.dm && link.mode === "mentions" && link.lastTs;
				const built = await this.inbound.build({
					...inbound,
					...(catchUp ? { context: { kind: "catch-up", afterTs: link.lastTs as string } } : {}),
				});
				const sent = built.attachments.length
					? await this.tasks.sendAttachments(link.t3ThreadId, built.prompt, built.attachments)
					: await this.tasks.send(link.t3ThreadId, built.prompt);
				this.store.setLastForwarded(channel, threadTs, ts);
				await this.acknowledge(channel, threadTs, ts);
				this.waiter.watch({ taskId: link.t3ThreadId, channel, threadTs, runId: sent.runId, message: { channel, ts } });
			} else {
				if (alert) {
					// The alert ledger: a repeat of an alert already being handled starts no new thread.
					const text = [words, attachmentsText(event.attachments)].filter(Boolean).join("\n");
					claimed = await this.admitAlert(text, channel, ts, threadTs);
					if (!claimed) return;
				}
				// A first mention inside an existing Slack thread brings the thread so far along.
				const insideThread = Boolean(event.thread_ts) && event.thread_ts !== ts;
				const built = await this.inbound.build({ ...inbound, ...(insideThread ? { context: { kind: "thread" } } : {}) });
				const titleSource = alert?.watch ? words || attachmentsText(event.attachments) || "Slack alert" : request;
				const started = await this.tasks.start({
					project,
					message: built.prompt,
					title: titleSource.split("\n")[0]?.trim().slice(0, 80) || "Slack request",
					clientRequestId: `slack-${channel}-${ts}`,
					...(built.attachments.length ? { attachments: built.attachments } : {}),
				});
				const mode: ThreadMode = alert?.watch ? "mentions" : trigger.dm ? "all" : this.config.threadMode;
				this.linkThread(channel, threadTs, started.taskId, mode);
				this.store.setLastForwarded(channel, threadTs, ts);
				if (claimed) {
					const fingerprint = claimed;
					claimed = undefined;
					const permalink = (await this.api.getPermalink(channel, threadTs)).permalink;
					this.store.setAlertThread(fingerprint, started.taskId, permalink);
				}
				const link = started.link ?? (await this.tasks.thread(started.taskId).catch(() => undefined))?.link;
				await this.post(channel, threadTs, `Started ${threadLabel(started.taskId, started.title, link)}. I will post the answer here.`);
				await this.react(channel, ts, REACTIONS.working);
				this.waiter.watch({ taskId: started.taskId, channel, threadTs, runId: started.runId, message: { channel, ts } });
			}
		} catch (error) {
			// A failed start leaves no thread handling the alert, so its next repeat may try again.
			if (claimed) this.store.dropAlert(claimed);
			const text = error instanceof UserError ? error.message : "The bridge could not reach T3. Check its logs.";
			if (!(error instanceof UserError)) console.error("task failed", error);
			await this.post(channel, threadTs, text);
			await this.react(channel, ts, REACTIONS.failed);
		}
	}

	/** Runs a bridge command. Nothing here reaches T3 as a prompt. */
	private async command(command: Command, channel: string, threadTs: string, dm = false): Promise<void> {
		if (command.kind === "help") {
			await this.post(channel, threadTs, HELP_TEXT);
			return;
		}
		if (dm && (command.kind === "unwatch" || (command.kind === "watch" && !command.threadId))) {
			await this.post(channel, threadTs, "In a direct message every reply in the thread goes to T3, so watch and unwatch do not apply.");
			return;
		}
		if (command.kind === "watch" && command.threadId) {
			const thread = await this.tasks.thread(command.threadId).catch(() => undefined);
			if (!thread) {
				await this.post(channel, threadTs, `I could not find T3 thread \`${command.threadId}\`.`);
				return;
			}
			this.linkThread(channel, threadTs, command.threadId, "all");
			await this.post(
				channel,
				threadTs,
				`Linked this Slack thread to ${threadLabel(command.threadId, thread.title, thread.link)}. I will forward every reply here to it.`,
			);
			return;
		}
		const link = this.store.slackThread(channel, threadTs);
		if (!link) {
			await this.post(
				channel,
				threadTs,
				"This Slack thread is not linked to a T3 thread. Mention me with a task to start one, or with `watch <T3 thread link>` to link one.",
			);
			return;
		}
		try {
			switch (command.kind) {
				case "watch":
					this.store.setThreadMode(channel, threadTs, "all");
					await this.post(channel, threadTs, "Watching. I will forward every reply in this thread to T3.");
					return;
				case "unwatch":
					this.store.setThreadMode(channel, threadTs, "mentions");
					await this.post(
						channel,
						threadTs,
						"Unwatched. I will forward only replies that mention me. Mention me with `watch` to forward every reply again.",
					);
					return;
				case "stop": {
					const result = await this.tasks.interrupt(link.t3ThreadId, "Stopped from Slack");
					await this.post(channel, threadTs, stopText(result.status));
					return;
				}
				case "status": {
					const thread = await this.tasks.thread(link.t3ThreadId);
					await this.post(
						channel,
						threadTs,
						[
							`T3 thread: ${threadLabel(link.t3ThreadId, thread.title, thread.link)}`,
							`Status: ${thread.status ?? "unknown"}`,
							`Watch mode: ${modeText(link.mode)}`,
						].join("\n"),
					);
					return;
				}
			}
		} catch (error) {
			const text = error instanceof UserError ? error.message : "The bridge could not reach T3. Check its logs.";
			if (!(error instanceof UserError)) console.error("slack command failed", error);
			await this.post(channel, threadTs, text);
		}
	}

	/**
	 * Checks an alert against the ledger. A new alert (or one first seen longer ago than SLACK_ALERT_DEDUPE_HOURS) is
	 * claimed and its fingerprint returned, so the caller starts a thread. A repeat gets 🔁, is counted, and on its
	 * first repeat only gets one line pointing at the thread already handling it; then undefined is returned.
	 */
	private async admitAlert(text: string, channel: string, ts: string, threadTs: string): Promise<string | undefined> {
		const fingerprint = alertFingerprint(text);
		const now = Date.now();
		const windowMs = (this.config.alertDedupeHours ?? 24) * 60 * 60 * 1000;
		// Reading and claiming the ledger row happen with no await between them, so two copies of an alert that
		// arrive together start one thread.
		const existing = this.store.alert(fingerprint);
		if (windowMs > 0 && existing && now - existing.firstSeen < windowMs) {
			const count = this.store.countAlertRepeat(fingerprint, now);
			await this.react(channel, ts, REACTIONS.repeat);
			if (count === 2) await this.post(channel, threadTs, await this.repeatText(existing));
			return undefined;
		}
		this.store.claimAlert({ fingerprint, sample: alertSample(text), channel, threadTs, now });
		return fingerprint;
	}

	/** The one line posted on an alert's first repeat. */
	private async repeatText(first: AlertRow): Promise<string> {
		const permalink =
			first.permalink ??
			(await this.api.getPermalink(first.channel, first.threadTs)).permalink ??
			messageLink((await this.auth()).url, first.channel, first.threadTs);
		const slack = permalink ? `<${permalink}|this Slack thread>` : "an earlier Slack thread";
		const thread = first.taskId ? await this.tasks.thread(first.taskId).catch(() => undefined) : undefined;
		const t3 = first.taskId ? ` and ${threadLabel(first.taskId, thread?.title, thread?.link)}` : "";
		const hours = this.config.alertDedupeHours ?? 24;
		return `🔁 Same alert as ${slack}, already handled there${t3}. I will not start another T3 thread for it; repeats in the next ${hours} h only get 🔁.`;
	}

	/**
	 * Posts as the bot for `POST /v1/slack/posts` (already validated against SLACK_POST_CHANNELS) and, with `taskId`,
	 * links the post's Slack thread to that T3 thread so replies reach it. Returns the first message's ts and link.
	 * A Slack thread already linked to another T3 thread is refused before any Slack call, so the agent token cannot
	 * take over a person's thread; one already linked to the same T3 thread keeps its link, mode and catch-up point.
	 */
	async postOutbound(post: OutboundPost): Promise<{ channel: string; ts: string; permalink: string | null }> {
		const existing = post.taskId && post.threadTs ? this.store.slackThread(post.channel, post.threadTs) : undefined;
		if (existing && existing.t3ThreadId !== post.taskId) {
			throw new OutboundError(409, "This Slack thread is already linked to another T3 thread.");
		}
		const [first, ...rest] = outboundParts(post.text);
		const result = await this.send(post.channel, post.threadTs, first as string);
		if (!result.ok || !result.ts) throw new OutboundError(502, `Slack refused the post: ${result.error ?? "unknown error"}.`);
		const threadTs = post.threadTs ?? result.ts;
		let last = result.ts;
		for (const part of rest) last = (await this.post(post.channel, threadTs, part)) ?? last;
		if (post.taskId && !existing) {
			this.linkThread(post.channel, threadTs, post.taskId, post.mode ?? this.config.threadMode);
			// Catch-up starts after the bridge's own post, so a later mention does not send the report back to T3.
			this.store.setLastForwarded(post.channel, threadTs, last);
		}
		const permalink =
			(await this.api.getPermalink(post.channel, result.ts)).permalink ??
			messageLink((await this.auth()).url, post.channel, result.ts) ??
			null;
		return { channel: post.channel, ts: result.ts, permalink };
	}

	/**
	 * Reads one page of a channel's top-level messages for `GET /v1/slack/history` (already validated against
	 * SLACK_READ_CHANNELS), newest first. Nothing is stored and no message text is logged. Slack's refusal (the bot is
	 * not in the channel, a missing scope) is reported with Slack's error code; a cursor Slack does not know is the
	 * caller's mistake.
	 */
	async readHistory(query: HistoryQuery): Promise<HistoryPage> {
		const result = await this.api.conversationsHistory(query);
		if (!result.ok) {
			throw new OutboundError(result.error === "invalid_cursor" ? 400 : 502, `Slack refused the read: ${result.error ?? "unknown error"}.`);
		}
		const nextCursor = (result.has_more && result.response_metadata?.next_cursor) || null;
		return { channel: query.channel, messages: historyMessages(result.messages ?? []), hasMore: nextCursor !== null, nextCursor };
	}

	/**
	 * Links a Slack thread to a T3 thread, replacing any earlier link. Later slices (outbound posts, DMs, alerts)
	 * link through here too.
	 */
	linkThread(channel: string, threadTs: string, t3ThreadId: string, mode: ThreadMode = this.config.threadMode): void {
		this.store.linkSlackThread(channel, threadTs, t3ThreadId, mode);
	}

	/**
	 * Posts a message as the bot and records it, so a 🔇 reaction on it can find its thread. Without `threadTs` the
	 * post is top level and is its own thread. Returns the new message's ts, or undefined when Slack refused it.
	 */
	async post(channel: string, threadTs: string | undefined, text: string, blocks?: unknown[]): Promise<string | undefined> {
		const result = await this.send(channel, threadTs, text, blocks);
		return result.ok ? result.ts : undefined;
	}

	/** `post` with Slack's error, for callers that report it. */
	private async send(
		channel: string,
		threadTs: string | undefined,
		text: string,
		blocks?: unknown[],
	): Promise<{ ok: boolean; ts?: string; error?: string }> {
		const result = await this.api.postMessage({ channel, threadTs, text, ...(blocks ? { blocks } : {}) });
		if (!result.ok || !result.ts) return { ok: false, error: result.error };
		this.store.recordBotPost(channel, result.ts, threadTs ?? result.ts);
		return { ok: true, ts: result.ts };
	}

	/** Adds a reaction. Returns false when Slack refused it (for example without `reactions:write`). */
	async react(channel: string, ts: string, name: string): Promise<boolean> {
		if (this.reactionsUnavailable) return false;
		const result = await this.api.addReaction(channel, ts, name);
		if (!result.ok && isPermissionError(result.error) && result.error !== "not_in_channel") this.reactionsUnavailable = true;
		return result.ok;
	}

	/** Removes one of the bridge's reactions. Failures are logged once by the client and otherwise ignored. */
	async unreact(channel: string, ts: string, name: string): Promise<void> {
		if (this.reactionsUnavailable) return;
		await this.api.removeReaction(channel, ts, name);
	}

	/** Marks a forwarded message 👀. Without the reactions scope it falls back to the old text reply. */
	private async acknowledge(channel: string, threadTs: string, ts: string): Promise<void> {
		if (await this.react(channel, ts, REACTIONS.working)) return;
		await this.post(channel, threadTs, "Sent to the same T3 thread. Working on it…");
	}

	/** Replaces a forwarded message's 👀 with ✅ or ❌ once its run's answer is posted. */
	private async finish(message: WaitMessage, ok: boolean): Promise<void> {
		if (this.reactionsUnavailable) return;
		await this.unreact(message.channel, message.ts, REACTIONS.working);
		await this.react(message.channel, message.ts, ok ? REACTIONS.done : REACTIONS.failed);
	}
}

/** `<link|title>` when T3 gave a link, else the title and id as code. */
function threadLabel(threadId: string, title: string | undefined, link: string | undefined): string {
	const label = (title?.trim() || "T3 thread").replace(/[|<>]/g, " ").replace(/&/g, "&amp;");
	if (link) return `<${link}|${label}>`;
	return title ? `${label} (\`${threadId}\`)` : `T3 thread \`${threadId}\``;
}

function modeText(mode: ThreadMode): string {
	return mode === "all" ? "all (every reply goes to T3)" : "mentions (only replies that mention me go to T3)";
}

function stopText(status: string): string {
	switch (status) {
		case "interrupt_requested":
			return "Stopping the T3 run. Its queued messages are held.";
		case "no_active_run":
			return "Nothing is running in the T3 thread.";
		case "interrupted":
			return "Stopped the T3 run.";
		case "completed":
		case "failed":
		case "cancelled":
		case "rolled_back":
			return `The T3 run had already ended (${status}).`;
		default:
			return `T3 answered: ${status}.`;
	}
}
