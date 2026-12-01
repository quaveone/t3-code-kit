import { defuseBroadcasts, splitForSlack, toSlackMrkdwn } from "./format.ts";
import type { Store, WaitMessage, WaitRun } from "./store.ts";
import type { Tasks, WaitResult } from "./tasks.ts";

/** What the waiter needs from Slack. The Slack bridge implements it, so every post is recorded the same way. */
export interface WaiterOutput {
	/** Posts in a Slack thread; returns the new message's ts, or undefined when the post failed. */
	post(channel: string, threadTs: string, text: string): Promise<string | undefined>;
	/** Replaces the 👀 on a forwarded message with ✅ (`ok`) or ❌. */
	finish(message: WaitMessage, ok: boolean): Promise<void>;
	/**
	 * Posts the T3 thread's pending questions after a run ended `waiting` for the person. Answering one follows the
	 * thread again through `watch`, so the next answer is posted too.
	 */
	questions?(input: { taskId: string; channel: string; threadTs: string; runId: string; link?: string }): Promise<unknown>;
	/** True when the T3 thread has a pending question not yet posted in Slack. */
	hasUnpostedQuestions?(taskId: string): Promise<boolean>;
}

export type WaiterOptions = {
	/** WAIT_TIMEOUT_MS: how long one run may take before the bridge stops waiting for it. */
	waitTimeoutMs: number;
	/** Pause after a failed T3 call before trying again. */
	retryDelayMs?: number;
	/** Consecutive failed T3 calls after which the wait gives up and says so. */
	maxFailures?: number;
};

/** Where a run's answer goes. */
type Target = { channel: string; threadTs: string };

/** Run statuses after which the answer is good news (✅). `waiting` means T3 asked the person something. */
const OK_STATUSES = new Set(["completed", "waiting", "idle"]);
/** A run that ended like this and was followed by a newer run has nothing worth posting. */
const SUPERSEDED_STATUSES = new Set(["interrupted", "cancelled", "rolled_back"]);
/** Longest pause between checks of a run that is still waiting for the person with nothing new. */
const MAX_NO_NEWS_DELAY_MS = 60_000;

/**
 * One durable waiter per T3 thread. However many Slack messages are forwarded to a thread, a single loop waits for
 * its runs in order and posts each run's answer once, in the Slack thread that started that run. Every wait, run and
 * forwarded message is in SQLite, so a bridge restart resumes the wait (`resume`) instead of losing the answer.
 */
export class Waiter {
	private loops = new Map<string, Promise<void>>();
	/** Background work outside the loops (marking the messages of expired waits), so `idle` can wait for it. */
	private chores = new Set<Promise<void>>();
	private retryDelayMs: number;
	private maxFailures: number;

	constructor(
		private store: Store,
		private tasks: Tasks,
		private output: WaiterOutput,
		private options: WaiterOptions,
	) {
		this.retryDelayMs = options.retryDelayMs ?? 5_000;
		this.maxFailures = options.maxFailures ?? 3;
	}

	/**
	 * Registers a run of a T3 thread whose answer goes to a Slack thread, and the Slack message that caused it (it
	 * gets ✅ or ❌ when that run's answer is posted). Starts the thread's loop unless one is already running; a
	 * follow-up joins the running loop. `runId` comes from `t3_thread_send` / `t3_thread_launch`; a steered
	 * message reuses the running run's id and so adds no new run, and that run's answer stays where it was going.
	 */
	watch(input: { taskId: string; channel: string; threadTs: string; runId?: string; message?: { channel: string; ts: string } }): void {
		const runId = input.runId ?? "";
		this.store.upsertWait({
			t3ThreadId: input.taskId,
			channel: input.channel,
			threadTs: input.threadTs,
			deadline: Date.now() + this.options.waitTimeoutMs,
		});
		this.store.addWaitRun(input.taskId, runId, { channel: input.channel, threadTs: input.threadTs });
		if (input.message) this.store.addWaitMessage(input.taskId, { ...input.message, runId });
		this.ensureLoop(input.taskId);
	}

	/**
	 * Called once at boot: resumes every stored wait that has not passed its deadline and drops the rest. The
	 * messages of a dropped wait get ❌ instead of keeping 👀 forever.
	 */
	resume(): number {
		let resumed = 0;
		for (const wait of this.store.waits()) {
			if (wait.deadline <= Date.now()) {
				console.error(`dropping an expired Slack wait for T3 thread ${wait.t3ThreadId}`);
				const messages = this.store.takeAllWaitMessages(wait.t3ThreadId);
				this.store.endWait(wait.t3ThreadId);
				this.chore(this.finishAll(messages, false));
				continue;
			}
			this.ensureLoop(wait.t3ThreadId);
			resumed++;
		}
		return resumed;
	}

	/** Resolves when no wait is running. For tests and shutdown. */
	async idle(): Promise<void> {
		while (this.loops.size > 0 || this.chores.size > 0) await Promise.all([...this.loops.values(), ...this.chores]);
	}

	isWaiting(taskId: string): boolean {
		return this.loops.has(taskId);
	}

	private chore(work: Promise<void>): void {
		const tracked = work.catch((error) => console.error("slack wait cleanup failed", error)).finally(() => this.chores.delete(tracked));
		this.chores.add(tracked);
	}

	private ensureLoop(taskId: string): void {
		if (this.loops.has(taskId)) return;
		const loop = this.loop(taskId)
			.catch((error) => console.error("slack wait failed", error))
			.finally(() => {
				// A loop that already handed over to a newer one must not unregister it.
				if (this.loops.get(taskId) === loop) this.loops.delete(taskId);
			});
		this.loops.set(taskId, loop);
	}

	/** Where a run's answer goes: the Slack thread that registered it, else (older rows) the wait's. */
	private targetOf(run: WaitRun | undefined, wait: Target | undefined): Target | undefined {
		return run?.target ?? wait;
	}

	private async loop(taskId: string): Promise<void> {
		let failures = 0;
		let noNewsDelayMs = this.retryDelayMs;
		while (true) {
			// Reading the next run and ending the wait happen in one synchronous step, so a follow-up registered by
			// `watch` either lands before this check (and is waited for) or finds no loop and starts a new one.
			const wait = this.store.wait(taskId);
			const run = wait && this.store.nextWaitRun(taskId);
			if (!wait || !run) {
				this.store.endWait(taskId);
				this.loops.delete(taskId);
				return;
			}
			const target = this.targetOf(run, wait) as Target;
			const remaining = wait.deadline - Date.now();
			if (remaining <= 0) {
				await this.timedOut(taskId, target);
				return;
			}
			let result: WaitResult;
			try {
				result = await this.tasks.waitForResult(taskId, { runId: run.runId || undefined, timeoutMs: remaining });
				failures = 0;
			} catch (error) {
				failures++;
				console.error(`waiting for T3 thread ${taskId} failed (${failures}/${this.maxFailures})`, error);
				if (failures >= this.maxFailures) {
					await this.gaveUp(taskId);
					return;
				}
				await Bun.sleep(this.retryDelayMs);
				continue;
			}
			if (result.timedOut) continue;
			if (await this.settled(taskId, run, target, result)) {
				noNewsDelayMs = this.retryDelayMs;
				continue;
			}
			// Still waiting for the person with nothing new to show: look again later, until the deadline.
			await Bun.sleep(Math.min(noNewsDelayMs, Math.max(0, wait.deadline - Date.now())));
			noNewsDelayMs = Math.min(noNewsDelayMs * 2, MAX_NO_NEWS_DELAY_MS);
		}
	}

	/**
	 * Posts a settled run's answer (once per assistant item) in the run's Slack thread and marks the messages that
	 * asked for it. Returns false, posting and marking nothing, when the run is `waiting` with no new assistant
	 * message and no question left to post: that is not an answer (T3 may not have left `waiting` after a question was
	 * answered yet), so the run is checked again.
	 */
	private async settled(taskId: string, run: WaitRun, target: Target, result: WaitResult): Promise<boolean> {
		const { seq, runId } = run;
		const superseded = SUPERSEDED_STATUSES.has(result.status) && this.store.hasWaitRunAfter(taskId, seq);
		const alreadyPosted = result.itemId !== undefined && result.itemId === this.store.lastPostedItem(taskId);
		if (result.status === "waiting" && (result.itemId === undefined || alreadyPosted) && this.output.hasUnpostedQuestions) {
			// When the check fails, behave as before rather than wait on a guess.
			const unposted = await this.output.hasUnpostedQuestions(taskId).catch(() => true);
			if (!unposted) return false;
		}
		if (!superseded && !alreadyPosted) {
			for (const part of answerMessages(taskId, result)) await this.output.post(target.channel, target.threadTs, part);
			if (result.itemId) this.store.setLastPostedItem(taskId, result.itemId);
		}
		const messages = this.store.takeWaitMessages(taskId, runId);
		// Done before the questions are posted: answering one re-adds a run through `watch`, which must not be
		// undone here.
		this.store.doneWaitRun(seq);
		// WAIT_TIMEOUT_MS counts per run: the next run gets a fresh deadline.
		this.store.setWaitDeadline(taskId, Date.now() + this.options.waitTimeoutMs);
		if (result.status === "waiting" && this.output.questions) {
			await this.output
				.questions({ taskId, channel: target.channel, threadTs: target.threadTs, runId: result.runId ?? runId, link: result.link })
				.catch((error) => console.error(`posting the pending questions of T3 thread ${taskId} failed`, error));
		}
		await this.finishAll(messages, OK_STATUSES.has(result.status));
		return true;
	}

	private async finishAll(messages: WaitMessage[], ok: boolean): Promise<void> {
		for (const message of messages) await this.output.finish(message, ok);
	}

	/** The wait ran out: every message still waiting gets ❌, and the run's Slack thread is told once. */
	private async timedOut(taskId: string, target: Target): Promise<void> {
		const messages = this.store.takeAllWaitMessages(taskId);
		this.store.endWait(taskId);
		this.loops.delete(taskId);
		await this.finishAll(messages, false);
		const link = await this.tasks
			.thread(taskId)
			.then((thread) => thread.link)
			.catch(() => undefined);
		const minutes = Math.round(this.options.waitTimeoutMs / 60_000);
		await this.output.post(
			target.channel,
			target.threadTs,
			`No answer after ${minutes} min, so I stopped waiting. Follow it in T3: ${link ?? `\`${taskId}\``}`,
		);
	}

	/** T3 could not be reached: every message still waiting gets ❌, and the current run's Slack thread is told. */
	private async gaveUp(taskId: string): Promise<void> {
		const target = this.targetOf(this.store.nextWaitRun(taskId), this.store.wait(taskId));
		const messages = this.store.takeAllWaitMessages(taskId);
		this.store.endWait(taskId);
		this.loops.delete(taskId);
		await this.finishAll(messages, false);
		if (target) await this.output.post(target.channel, target.threadTs, "The bridge could not reach T3. Check its logs.");
	}
}

/** Characters per answer message; leaves room under Slack's 4,000 for the status header and the "cut" line. */
const ANSWER_PART_CHARS = 3_400;

/**
 * A T3 answer as Slack messages: GitHub Markdown converted to Slack mrkdwn, broadcasts and user-group mentions
 * defused so an answer cannot page a channel, and split into at most four parts. The
 * first part starts with the status header (already mrkdwn, so it is not converted); when the answer does not fit,
 * the last part ends with a link to the full answer in T3.
 */
export function answerMessages(taskId: string, result: { status: string; reply: string; link?: string }): string[] {
	const header = `*${result.status}*${result.link ? ` · ${result.link}` : ""}`;
	const { parts, truncated } = splitForSlack(defuseBroadcasts(toSlackMrkdwn(result.reply)), { maxChars: ANSWER_PART_CHARS });
	if (parts.length === 0) parts.push("(no reply text)");
	if (truncated) {
		const where = result.link ? `<${result.link}|open the T3 thread>` : `T3 thread \`${taskId}\``;
		parts[parts.length - 1] += `\n_… cut here. Full answer in T3: ${where}_`;
	}
	parts[0] = `${header}\n${parts[0]}`;
	return parts;
}
