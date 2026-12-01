/**
 * T3's pending questions in Slack. When a run stops to ask the person something, each pending request is posted in
 * the Slack thread once: single-choice questions as Block Kit buttons, anything else (multi-select, free text) as
 * text with a T3 link. A click by an allowed user is sent to T3 with `t3_pending_request respond`, the message is
 * updated to show who chose what, and once T3 took the answer the waiter follows the thread again so its next answer
 * is posted.
 */

import { defuseBroadcasts } from "./format.ts";
import type { SlackApi } from "./slack-api.ts";
import type { PendingQuestion, QuestionRow, QuestionSelection, QuestionState, Store, ThreadMode } from "./store.ts";
import type { Tasks } from "./tasks.ts";

/** Prefix of every answer button's `action_id`; the rest is `<question index>:<option index>`. */
export const ANSWER_ACTION_PREFIX = "t3q:";

export const NOT_ALLOWED_TO_ANSWER = "Only people allowed to use this bridge can answer T3's questions.";

/** Slack Block Kit limits the rendering respects. */
const MAX_BUTTONS = 25;
const MAX_BLOCKS = 50;
const HEADER_CHARS = 150;
const BUTTON_CHARS = 75;
const SECTION_CHARS = 3000;
const CONTEXT_CHARS = 2000;

/** What the questions module needs from the bridge. */
export interface QuestionsHost {
	api: SlackApi;
	store: Store;
	tasks: Tasks;
	allowedUsers: ReadonlySet<string>;
	/** Posts as the bot (recorded like every bridge post); returns the ts, or undefined when Slack refused it. */
	post(channel: string, threadTs: string, text: string, blocks?: unknown[]): Promise<string | undefined>;
	/** Follows a T3 thread again after its question was answered (without `runId`: its newest run). */
	watch(input: { taskId: string; channel: string; threadTs: string; runId?: string }): void;
	/** How often, and for how long at most, to check that T3 took an answer before following the thread again. */
	answerPollMs?: number;
	answerPollMaxMs?: number;
}

/** A Slack `block_actions` interaction payload, reduced to the fields the bridge reads. */
export type BlockActionsPayload = {
	type: string;
	user?: { id?: string };
	channel?: { id?: string };
	container?: { channel_id?: string; message_ts?: string; thread_ts?: string };
	message?: { ts?: string; thread_ts?: string };
	actions?: { action_id?: string; value?: string }[];
};

/** Escapes text for Slack mrkdwn, so T3's words cannot form links or mentions. */
export function escapeMrkdwn(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function cut(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** True when every question is single-choice with 1 to 25 options, so all of them can be buttons. */
export function buttonable(questions: PendingQuestion[]): boolean {
	return (
		questions.length > 0 &&
		questions.length <= 10 &&
		questions.every((q) => !q.multiSelect && q.options.length > 0 && q.options.length <= MAX_BUTTONS)
	);
}

/** The value T3 expects for a chosen option: its `value`, or its `label` when it has none (as T3's own UI sends). */
export function optionAnswer(option: PendingQuestion["options"][number]): string {
	return option.value ?? option.label;
}

/** The `answers` record for `respond`, or undefined while a question has no pick yet. */
export function answersFor(
	questions: PendingQuestion[],
	selections: Record<string, QuestionSelection>,
): Record<string, string> | undefined {
	const answers: Record<string, string> = {};
	for (const [index, question] of questions.entries()) {
		const option = question.options[selections[index]?.option ?? -1];
		if (!option) return undefined;
		answers[question.id] = optionAnswer(option);
	}
	return answers;
}

/** The button value: the question row and the option, never a T3 id (they contain `:` and can be long). */
function buttonValue(rowId: number, question: number, option: number): string {
	return JSON.stringify({ r: rowId, q: question, o: option });
}

export function parseButtonValue(value: string | undefined): { r: number; q: number; o: number } | undefined {
	try {
		const parsed = JSON.parse(value ?? "") as { r?: unknown; q?: unknown; o?: unknown };
		const ok = [parsed.r, parsed.q, parsed.o].every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0);
		return ok ? { r: parsed.r as number, q: parsed.q as number, o: parsed.o as number } : undefined;
	} catch {
		return undefined;
	}
}

/** The footer line under a question message for each state. */
const STATE_NOTES: Record<QuestionState, string> = {
	posting: "",
	open: "T3 is waiting for an answer. Pick one here, or answer in T3.",
	answering: "Sending the answer to T3…",
	answered: "Answer sent to T3.",
	closed: "T3 no longer has this question open: it was answered or dismissed there.",
	text: "",
};

/**
 * A question message as Block Kit: per question a header, the question, then its buttons (with option
 * descriptions as context) or, once picked, who chose what. `note` replaces the state's footer line.
 */
export function questionBlocks(
	input: { id: number; questions: PendingQuestion[]; selections: Record<string, QuestionSelection>; state: QuestionState; link?: string },
	note?: string,
): { text: string; blocks: unknown[] } {
	const blocks: unknown[] = [];
	for (const [index, question] of input.questions.entries()) {
		blocks.push({ type: "header", text: { type: "plain_text", text: cut(question.header?.trim() || "T3 asks", HEADER_CHARS), emoji: true } });
		blocks.push({ type: "section", text: { type: "mrkdwn", text: cut(escapeMrkdwn(question.question), SECTION_CHARS) } });
		const selection = input.selections[index];
		const chosen = selection ? question.options[selection.option] : undefined;
		if (chosen && selection) {
			blocks.push({
				type: "section",
				text: { type: "mrkdwn", text: cut(`✅ <@${selection.user}> chose *${escapeMrkdwn(chosen.label)}*`, SECTION_CHARS) },
			});
			continue;
		}
		if (input.state !== "open") continue;
		blocks.push({
			type: "actions",
			block_id: `t3q-${index}`,
			elements: question.options.slice(0, MAX_BUTTONS).map((option, optionIndex) => ({
				type: "button",
				text: { type: "plain_text", text: cut(option.label, BUTTON_CHARS), emoji: true },
				action_id: `${ANSWER_ACTION_PREFIX}${index}:${optionIndex}`,
				value: buttonValue(input.id, index, optionIndex),
			})),
		});
		const described = question.options.filter((option) => option.description?.trim() && option.description.trim() !== option.label.trim());
		if (described.length > 0) {
			const lines = described.map((option) => `*${escapeMrkdwn(option.label)}*: ${escapeMrkdwn(option.description?.trim() ?? "")}`);
			blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: cut(lines.join("\n"), CONTEXT_CHARS) }] });
		}
	}
	const footer = note ?? STATE_NOTES[input.state];
	if (footer) {
		const where = input.link && input.state === "open" && note === undefined ? ` <${input.link}|Open the T3 thread>.` : "";
		blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `${footer}${where}` }] });
	}
	const first = input.questions[0];
	return { text: cut(defuseBroadcasts(`T3 asks: ${first?.question ?? "a question"}`), SECTION_CHARS), blocks };
}

/**
 * A request that cannot be buttons (multi-select, free text, too many options) as one text message: each question
 * with its options, then where to answer. In a thread in `mentions` mode a plain reply is not forwarded, so the last
 * line asks for a mention there.
 */
export function questionText(questions: PendingQuestion[], link: string | undefined, taskId: string, mode: ThreadMode = "all"): string {
	const parts = questions.map((question) => {
		const lines = [`*T3 asks: ${escapeMrkdwn(question.header?.trim() || "a question")}*`, escapeMrkdwn(question.question)];
		if (question.options.length > 0) {
			const kind = question.multiSelect ? "Options (choose one or more)" : "Options";
			const options = question.options.map((option) => {
				const description = option.description?.trim() && option.description.trim() !== option.label.trim() ? `: ${option.description.trim()}` : "";
				return `• *${escapeMrkdwn(option.label)}*${escapeMrkdwn(description)}`;
			});
			lines.push(`${kind}:`, ...options);
		}
		return lines.join("\n");
	});
	const where = link ? `<${link}|in T3>` : `in T3 (thread \`${taskId}\`)`;
	parts.push(
		mode === "mentions"
			? `_Answer ${where}, or mention me in this thread with your answer._`
			: `_Answer ${where}, or reply in this thread and I will pass your reply to T3._`,
	);
	return cut(defuseBroadcasts(parts.join("\n\n")), 3_900);
}

export class SlackQuestions {
	constructor(private host: QuestionsHost) {}

	/**
	 * Posts each pending question of a T3 thread that was not posted before. Called by the waiter when a run ends
	 * waiting for the person. Failures are logged; a question that could not be read or posted is tried again on
	 * the next wait.
	 */
	async postPending(input: { taskId: string; channel: string; threadTs: string; runId: string; link?: string }): Promise<number> {
		const { store, tasks } = this.host;
		let requestIds: string[];
		try {
			requestIds = await tasks.pendingRequests(input.taskId);
		} catch (error) {
			console.error(`listing pending questions of T3 thread ${input.taskId} failed`, error instanceof Error ? error.message : error);
			return 0;
		}
		let posted = 0;
		for (const requestId of requestIds) {
			const id = store.claimQuestion({ t3ThreadId: input.taskId, requestId, channel: input.channel, threadTs: input.threadTs, runId: input.runId });
			if (id === undefined) continue;
			try {
				const questions = await tasks.readPendingRequest(input.taskId, requestId);
				if (questions.length === 0) {
					store.dropQuestion(id);
					continue;
				}
				let ts: string | undefined;
				let state: QuestionState = "text";
				if (buttonable(questions)) {
					const view = questionBlocks({ id, questions, selections: {}, state: "open", link: input.link });
					if (view.blocks.length <= MAX_BLOCKS) {
						ts = await this.host.post(input.channel, input.threadTs, view.text, view.blocks);
						if (ts) state = "open";
					}
				}
				// Text when the question cannot be buttons, or when Slack refused the blocks. A DM thread forwards every reply.
				const mode = input.channel.startsWith("D") ? "all" : (store.slackThread(input.channel, input.threadTs)?.mode ?? "all");
				ts ??= await this.host.post(input.channel, input.threadTs, questionText(questions, input.link, input.taskId, mode));
				if (!ts) {
					store.dropQuestion(id);
					continue;
				}
				store.setQuestionPosted(id, ts, questions, state, input.link);
				posted++;
			} catch (error) {
				store.dropQuestion(id);
				console.error(`posting a pending question of T3 thread ${input.taskId} failed`, error instanceof Error ? error.message : error);
			}
		}
		return posted;
	}

	/** True when the T3 thread has a pending question that was never claimed for Slack. */
	async hasUnposted(taskId: string): Promise<boolean> {
		const requestIds = await this.host.tasks.pendingRequests(taskId);
		return requestIds.some((requestId) => !this.host.store.hasQuestion(taskId, requestId));
	}

	/**
	 * Called at boot, where the waits are resumed: drops questions a stopped process left `posting` and reopens those
	 * it left `answering`, showing their buttons again so a click can answer them.
	 */
	recover(): number {
		const reopened = this.host.store.recoverQuestions();
		for (const row of reopened) {
			void this.render(row).catch((error) => console.error("showing a reopened question failed", error instanceof Error ? error.message : error));
		}
		return reopened.length;
	}

	/** Handles a click on an answer button. Runs after the interaction was acknowledged. */
	async onAction(payload: BlockActionsPayload): Promise<void> {
		const { api, store } = this.host;
		const action = payload.actions?.find((entry) => entry.action_id?.startsWith(ANSWER_ACTION_PREFIX));
		const ref = action && parseButtonValue(action.value);
		const user = payload.user?.id;
		const channel = payload.channel?.id ?? payload.container?.channel_id;
		if (!ref || !user || !channel) return;
		const row = store.question(ref.r);
		const threadTs = row?.threadTs ?? payload.message?.thread_ts ?? payload.container?.thread_ts;
		if (!this.host.allowedUsers.has(user)) {
			await api.postEphemeral({ channel, user, text: NOT_ALLOWED_TO_ANSWER, threadTs });
			return;
		}
		if (!row || row.channel !== channel) {
			await api.postEphemeral({ channel, user, text: "I no longer know this question. Answer it in T3.", threadTs });
			return;
		}
		if (row.state === "answered" || row.state === "closed") {
			await this.render(row, row.state === "answered" ? "This question was already answered." : undefined);
			return;
		}
		if (row.state !== "open") return;
		const question = row.questions[ref.q];
		if (!question?.options[ref.o]) return;
		// Reading the row and saving the pick happen with no await between them, so two quick clicks cannot both
		// complete the answer.
		const selections = { ...row.selections, [ref.q]: { option: ref.o, user } };
		store.setQuestionSelections(row.id, selections);
		const answers = answersFor(row.questions, selections);
		if (!answers) {
			await this.render({ ...row, selections });
			return;
		}
		if (!store.moveQuestion(row.id, "open", "answering")) return;
		await this.render({ ...row, selections, state: "answering" });
		try {
			await this.host.tasks.respondPendingRequest(row.t3ThreadId, row.requestId, answers);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (/already answered|no longer pending|not found/i.test(message)) {
				store.moveQuestion(row.id, "answering", "closed");
				await this.render({ ...row, selections, state: "closed" });
				return;
			}
			console.error(`answering a question of T3 thread ${row.t3ThreadId} failed`, message);
			store.setQuestionSelections(row.id, {});
			store.moveQuestion(row.id, "answering", "open");
			await this.render({ ...row, selections: {}, state: "open" });
			await api.postEphemeral({ channel, user, text: "I could not send your answer to T3. Try again, or answer in T3.", threadTs });
			return;
		}
		store.moveQuestion(row.id, "answering", "answered");
		await this.render({ ...row, selections, state: "answered" });
		// Following the old run at once can find it still `waiting` with the answer already posted, and T3 may go on in
		// a new run; so wait until T3 no longer lists the request, then follow the thread's newest run.
		await this.untilTaken(row.t3ThreadId, row.requestId);
		this.host.watch({ taskId: row.t3ThreadId, channel: row.channel, threadTs: row.threadTs });
	}

	/** Polls T3's pending requests until `requestId` is gone, every 500 ms for at most 15 s. A failed check stops early. */
	private async untilTaken(taskId: string, requestId: string): Promise<void> {
		const interval = this.host.answerPollMs ?? 500;
		const deadline = Date.now() + (this.host.answerPollMaxMs ?? 15_000);
		while (true) {
			try {
				if (!(await this.host.tasks.pendingRequests(taskId)).includes(requestId)) return;
			} catch (error) {
				console.error(`checking that T3 thread ${taskId} took an answer failed`, error instanceof Error ? error.message : error);
				return;
			}
			if (Date.now() + interval > deadline) return;
			await Bun.sleep(interval);
		}
	}

	/** Updates a question message to show its current state. */
	private async render(row: QuestionRow, note?: string): Promise<void> {
		if (!row.ts) return;
		const view = questionBlocks(row, note);
		await this.host.api.updateMessage({ channel: row.channel, ts: row.ts, text: view.text, blocks: view.blocks });
	}
}
