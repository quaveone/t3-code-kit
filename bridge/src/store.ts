import { Database } from "bun:sqlite";

/**
 * How a linked Slack thread forwards replies: `all` forwards every reply by an allowed user, `mentions` only replies
 * that mention the bot.
 */
export type ThreadMode = "all" | "mentions";

/** `lastTs` is the newest Slack message the bridge forwarded from this thread, when known. */
export type SlackThreadLink = { t3ThreadId: string; mode: ThreadMode; lastTs?: string };

/** A durable wait: the bridge posts this T3 thread's answers in this Slack thread until its runs settle. */
export type WaitRow = { t3ThreadId: string; channel: string; threadTs: string; deadline: number };

/**
 * A run the waiter still has to see settle. `runId` is "" when T3 did not say which run it was. `target` is the Slack
 * thread its answer goes to; missing on rows stored before runs had one.
 */
export type WaitRun = { seq: number; t3ThreadId: string; runId: string; target?: { channel: string; threadTs: string } };

/** A Slack message that was forwarded to a run and wears the 👀 reaction until that run's answer is posted. */
export type WaitMessage = { channel: string; ts: string; runId: string };

/** A linked Slack thread as the App Home lists it, newest first. */
export type SlackThreadRow = SlackThreadLink & { channel: string; threadTs: string; createdAt: string };

/**
 * A T3 pending question posted in Slack. `posting` while the bridge claims and posts it, `open` while its buttons
 * wait for a click, `answering` while the answer is being sent to T3, `answered` once T3 took it, `closed` when T3
 * no longer had it pending, `text` when it was posted as text (multi-select or no options).
 */
export type QuestionState = "posting" | "open" | "answering" | "answered" | "closed" | "text";

/** One question of a T3 user-input request, as `t3_pending_request read` returns it. */
export type PendingQuestion = {
	id: string;
	header?: string;
	question: string;
	options: { label: string; description?: string; value?: string }[];
	multiSelect?: boolean;
	allowCustomAnswer?: boolean;
};

/** A person's pick for one question: the option index and who clicked. */
export type QuestionSelection = { option: number; user: string };

export type QuestionRow = {
	id: number;
	t3ThreadId: string;
	requestId: string;
	channel: string;
	threadTs: string;
	/** The Slack message holding the question; empty until it is posted. */
	ts: string;
	/** The run that asked, so the waiter can follow it again once the question is answered. */
	runId: string;
	questions: PendingQuestion[];
	/** Picks by question index. */
	selections: Record<string, QuestionSelection>;
	state: QuestionState;
	/** The T3 thread's link, shown under open questions. */
	link?: string;
};

/** One alert fingerprint in the ledger. Times are epoch milliseconds. */
export type AlertRow = {
	fingerprint: string;
	sample: string;
	count: number;
	firstSeen: number;
	lastSeen: number;
	/** The Slack message (and so thread) that started the T3 thread. */
	channel: string;
	threadTs: string;
	permalink?: string;
	/** The T3 thread handling it; missing while it is being started. */
	taskId?: string;
};

/** Small key/value + Slack-thread store on one SQLite file (one bridge container). */
export class Store {
	private db: Database;

	constructor(path: string) {
		this.db = new Database(path, { create: true });
		this.db.exec("PRAGMA journal_mode = WAL");
		this.db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		this.db.exec(
			`CREATE TABLE IF NOT EXISTS slack_threads (
				channel TEXT NOT NULL,
				thread_ts TEXT NOT NULL,
				t3_thread_id TEXT NOT NULL,
				created_at TEXT NOT NULL DEFAULT (datetime('now')),
				PRIMARY KEY (channel, thread_ts)
			)`,
		);
		this.db.exec(
			"CREATE TABLE IF NOT EXISTS slack_events (event_id TEXT PRIMARY KEY, seen_at TEXT NOT NULL DEFAULT (datetime('now')))",
		);
		// Links made before thread modes existed keep forwarding every reply.
		this.addColumn("slack_threads", "mode", "TEXT NOT NULL DEFAULT 'all'");
		// The newest forwarded message, so a later mention can catch T3 up on the replies skipped in between.
		this.addColumn("slack_threads", "last_ts", "TEXT");
		// The bridge's own posts, so a reaction (which names only channel and ts) finds its Slack thread.
		this.db.exec(
			`CREATE TABLE IF NOT EXISTS slack_posts (
				channel TEXT NOT NULL,
				ts TEXT NOT NULL,
				thread_ts TEXT NOT NULL,
				created_at TEXT NOT NULL DEFAULT (datetime('now')),
				PRIMARY KEY (channel, ts)
			)`,
		);
		this.db.exec("DELETE FROM slack_posts WHERE created_at < datetime('now', '-90 days')");
		this.db.exec(
			`CREATE TABLE IF NOT EXISTS slack_waits (
				t3_thread_id TEXT PRIMARY KEY,
				channel TEXT NOT NULL,
				thread_ts TEXT NOT NULL,
				deadline INTEGER NOT NULL
			)`,
		);
		this.db.exec(
			`CREATE TABLE IF NOT EXISTS slack_wait_runs (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				t3_thread_id TEXT NOT NULL,
				run_id TEXT NOT NULL,
				UNIQUE (t3_thread_id, run_id)
			)`,
		);
		// The Slack thread a run's answer goes to: the one that started the run. Two Slack threads can be linked to one
		// T3 thread, so the wait row (which follows whichever spoke last) is only the fallback for older rows.
		this.addColumn("slack_wait_runs", "channel", "TEXT");
		this.addColumn("slack_wait_runs", "thread_ts", "TEXT");
		this.db.exec(
			`CREATE TABLE IF NOT EXISTS slack_wait_messages (
				channel TEXT NOT NULL,
				ts TEXT NOT NULL,
				t3_thread_id TEXT NOT NULL,
				run_id TEXT NOT NULL,
				PRIMARY KEY (channel, ts)
			)`,
		);
		this.db.exec(
			"CREATE TABLE IF NOT EXISTS t3_posted (t3_thread_id TEXT PRIMARY KEY, item_id TEXT NOT NULL)",
		);
		// Pending T3 questions posted in Slack. The (thread, request) key is how a question is never posted twice; the
		// row id is what a button carries, since T3 ids contain `:` and buttons hold at most 2,000 characters.
		this.db.exec(
			`CREATE TABLE IF NOT EXISTS slack_questions (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				t3_thread_id TEXT NOT NULL,
				request_id TEXT NOT NULL,
				channel TEXT NOT NULL,
				thread_ts TEXT NOT NULL,
				ts TEXT NOT NULL DEFAULT '',
				run_id TEXT NOT NULL DEFAULT '',
				questions TEXT NOT NULL DEFAULT '[]',
				selections TEXT NOT NULL DEFAULT '{}',
				state TEXT NOT NULL DEFAULT 'posting',
				link TEXT,
				created_at TEXT NOT NULL DEFAULT (datetime('now')),
				UNIQUE (t3_thread_id, request_id)
			)`,
		);
		this.db.exec("DELETE FROM slack_questions WHERE created_at < datetime('now', '-90 days')");
		// Alerts started by bots and webhooks, by fingerprint, so a repeat does not start another T3 thread.
		this.db.exec(
			`CREATE TABLE IF NOT EXISTS slack_alerts (
				fingerprint TEXT PRIMARY KEY,
				sample TEXT NOT NULL,
				count INTEGER NOT NULL DEFAULT 1,
				first_seen INTEGER NOT NULL,
				last_seen INTEGER NOT NULL,
				channel TEXT NOT NULL,
				thread_ts TEXT NOT NULL,
				permalink TEXT,
				t3_thread_id TEXT
			)`,
		);
		this.db.query("DELETE FROM slack_alerts WHERE last_seen < ?").run(Date.now() - 90 * 24 * 60 * 60 * 1000);
	}

	/** `ALTER TABLE ... ADD COLUMN` once, so an existing database file keeps its rows. */
	private addColumn(table: string, column: string, definition: string): void {
		const columns = this.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
		if (!columns.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
	}

	get<T>(key: string): T | undefined {
		const row = this.db.query("SELECT value FROM kv WHERE key = ?").get(key) as
			| { value: string }
			| null;
		return row ? (JSON.parse(row.value) as T) : undefined;
	}

	set(key: string, value: unknown): void {
		this.db
			.query("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
			.run(key, JSON.stringify(value));
	}

	delete(key: string): void {
		this.db.query("DELETE FROM kv WHERE key = ?").run(key);
	}

	t3ThreadFor(channel: string, threadTs: string): string | undefined {
		return this.slackThread(channel, threadTs)?.t3ThreadId;
	}

	/** The T3 thread and watch mode a Slack thread is linked to. */
	slackThread(channel: string, threadTs: string): SlackThreadLink | undefined {
		const row = this.db
			.query("SELECT t3_thread_id, mode, last_ts FROM slack_threads WHERE channel = ? AND thread_ts = ?")
			.get(channel, threadTs) as { t3_thread_id: string; mode: string; last_ts: string | null } | null;
		if (!row) return undefined;
		return {
			t3ThreadId: row.t3_thread_id,
			mode: row.mode === "mentions" ? "mentions" : "all",
			...(row.last_ts ? { lastTs: row.last_ts } : {}),
		};
	}

	/** Records the newest Slack message forwarded from a linked thread. An older ts never replaces a newer one. */
	setLastForwarded(channel: string, threadTs: string, ts: string): void {
		this.db
			.query(
				"UPDATE slack_threads SET last_ts = ? WHERE channel = ? AND thread_ts = ? AND (last_ts IS NULL OR CAST(last_ts AS REAL) < CAST(? AS REAL))",
			)
			.run(ts, channel, threadTs, ts);
	}

	/** Links (or relinks) a Slack thread to a T3 thread. */
	linkSlackThread(channel: string, threadTs: string, t3ThreadId: string, mode: ThreadMode = "all"): void {
		this.db
			.query("INSERT OR REPLACE INTO slack_threads (channel, thread_ts, t3_thread_id, mode) VALUES (?, ?, ?, ?)")
			.run(channel, threadTs, t3ThreadId, mode);
	}

	/** Changes a link's mode. Returns the previous mode, or undefined when the thread is not linked. */
	setThreadMode(channel: string, threadTs: string, mode: ThreadMode): ThreadMode | undefined {
		const previous = this.slackThread(channel, threadTs)?.mode;
		if (previous) {
			this.db.query("UPDATE slack_threads SET mode = ? WHERE channel = ? AND thread_ts = ?").run(mode, channel, threadTs);
		}
		return previous;
	}

	/** The newest linked Slack threads, for the App Home. */
	recentSlackThreads(limit: number): SlackThreadRow[] {
		const rows = this.db
			.query(
				"SELECT channel, thread_ts, t3_thread_id, mode, last_ts, created_at FROM slack_threads ORDER BY created_at DESC, rowid DESC LIMIT ?",
			)
			.all(limit) as { channel: string; thread_ts: string; t3_thread_id: string; mode: string; last_ts: string | null; created_at: string }[];
		return rows.map((row) => ({
			channel: row.channel,
			threadTs: row.thread_ts,
			t3ThreadId: row.t3_thread_id,
			mode: row.mode === "mentions" ? "mentions" : "all",
			...(row.last_ts ? { lastTs: row.last_ts } : {}),
			createdAt: row.created_at,
		}));
	}

	/** Remembers a message the bridge posted. A top-level post is its own thread (`threadTs` = `ts`). */
	recordBotPost(channel: string, ts: string, threadTs: string): void {
		this.db.query("INSERT OR IGNORE INTO slack_posts (channel, ts, thread_ts) VALUES (?, ?, ?)").run(channel, ts, threadTs);
	}

	/** The Slack thread of a message the bridge posted, or undefined for anyone else's message. */
	threadOfBotPost(channel: string, ts: string): string | undefined {
		const row = this.db.query("SELECT thread_ts FROM slack_posts WHERE channel = ? AND ts = ?").get(channel, ts) as
			| { thread_ts: string }
			| null;
		return row?.thread_ts;
	}

	/**
	 * Creates the wait for a T3 thread, or points an existing one at the Slack thread that spoke last. An existing
	 * wait keeps its deadline, which belongs to the run it is waiting on.
	 */
	upsertWait(wait: WaitRow): void {
		this.db
			.query(
				`INSERT INTO slack_waits (t3_thread_id, channel, thread_ts, deadline) VALUES (?, ?, ?, ?)
				ON CONFLICT(t3_thread_id) DO UPDATE SET channel = excluded.channel, thread_ts = excluded.thread_ts`,
			)
			.run(wait.t3ThreadId, wait.channel, wait.threadTs, wait.deadline);
	}

	wait(t3ThreadId: string): WaitRow | undefined {
		const row = this.db
			.query("SELECT t3_thread_id, channel, thread_ts, deadline FROM slack_waits WHERE t3_thread_id = ?")
			.get(t3ThreadId) as { t3_thread_id: string; channel: string; thread_ts: string; deadline: number } | null;
		return row ? { t3ThreadId: row.t3_thread_id, channel: row.channel, threadTs: row.thread_ts, deadline: row.deadline } : undefined;
	}

	waits(): WaitRow[] {
		const rows = this.db.query("SELECT t3_thread_id FROM slack_waits").all() as { t3_thread_id: string }[];
		return rows.map((row) => this.wait(row.t3_thread_id)).filter((wait): wait is WaitRow => Boolean(wait));
	}

	setWaitDeadline(t3ThreadId: string, deadline: number): void {
		this.db.query("UPDATE slack_waits SET deadline = ? WHERE t3_thread_id = ?").run(deadline, t3ThreadId);
	}

	/** Deletes a wait with its runs and messages. */
	endWait(t3ThreadId: string): void {
		this.db.query("DELETE FROM slack_waits WHERE t3_thread_id = ?").run(t3ThreadId);
		this.db.query("DELETE FROM slack_wait_runs WHERE t3_thread_id = ?").run(t3ThreadId);
		this.db.query("DELETE FROM slack_wait_messages WHERE t3_thread_id = ?").run(t3ThreadId);
	}

	/**
	 * Adds a run to wait for, with the Slack thread its answer goes to. A run already known (a steered message) is not
	 * added twice and keeps the target of the message that registered it first.
	 */
	addWaitRun(t3ThreadId: string, runId: string, target?: { channel: string; threadTs: string }): void {
		this.db
			.query("INSERT OR IGNORE INTO slack_wait_runs (t3_thread_id, run_id, channel, thread_ts) VALUES (?, ?, ?, ?)")
			.run(t3ThreadId, runId, target?.channel ?? null, target?.threadTs ?? null);
	}

	/** The oldest run of a wait that has not settled yet. */
	nextWaitRun(t3ThreadId: string): WaitRun | undefined {
		const row = this.db
			.query("SELECT seq, run_id, channel, thread_ts FROM slack_wait_runs WHERE t3_thread_id = ? ORDER BY seq LIMIT 1")
			.get(t3ThreadId) as { seq: number; run_id: string; channel: string | null; thread_ts: string | null } | null;
		if (!row) return undefined;
		return {
			seq: row.seq,
			t3ThreadId,
			runId: row.run_id,
			...(row.channel && row.thread_ts ? { target: { channel: row.channel, threadTs: row.thread_ts } } : {}),
		};
	}

	hasWaitRunAfter(t3ThreadId: string, seq: number): boolean {
		return Boolean(this.db.query("SELECT 1 FROM slack_wait_runs WHERE t3_thread_id = ? AND seq > ?").get(t3ThreadId, seq));
	}

	doneWaitRun(seq: number): void {
		this.db.query("DELETE FROM slack_wait_runs WHERE seq = ?").run(seq);
	}

	addWaitMessage(t3ThreadId: string, message: WaitMessage): void {
		this.db
			.query("INSERT OR REPLACE INTO slack_wait_messages (channel, ts, t3_thread_id, run_id) VALUES (?, ?, ?, ?)")
			.run(message.channel, message.ts, t3ThreadId, message.runId);
	}

	/** Removes and returns the messages waiting on one run of a T3 thread. */
	takeWaitMessages(t3ThreadId: string, runId: string): WaitMessage[] {
		const rows = this.db
			.query("SELECT channel, ts, run_id FROM slack_wait_messages WHERE t3_thread_id = ? AND run_id = ?")
			.all(t3ThreadId, runId) as { channel: string; ts: string; run_id: string }[];
		this.db.query("DELETE FROM slack_wait_messages WHERE t3_thread_id = ? AND run_id = ?").run(t3ThreadId, runId);
		return rows.map((row) => ({ channel: row.channel, ts: row.ts, runId: row.run_id }));
	}

	/** Removes and returns every message still waiting on any run of a T3 thread, for a wait that ends unanswered. */
	takeAllWaitMessages(t3ThreadId: string): WaitMessage[] {
		const rows = this.db
			.query("SELECT channel, ts, run_id FROM slack_wait_messages WHERE t3_thread_id = ?")
			.all(t3ThreadId) as { channel: string; ts: string; run_id: string }[];
		this.db.query("DELETE FROM slack_wait_messages WHERE t3_thread_id = ?").run(t3ThreadId);
		return rows.map((row) => ({ channel: row.channel, ts: row.ts, runId: row.run_id }));
	}

	/** The newest assistant item already posted for a T3 thread, so no answer is posted twice. */
	lastPostedItem(t3ThreadId: string): string | undefined {
		const row = this.db.query("SELECT item_id FROM t3_posted WHERE t3_thread_id = ?").get(t3ThreadId) as
			| { item_id: string }
			| null;
		return row?.item_id;
	}

	setLastPostedItem(t3ThreadId: string, itemId: string): void {
		this.db
			.query("INSERT INTO t3_posted (t3_thread_id, item_id) VALUES (?, ?) ON CONFLICT(t3_thread_id) DO UPDATE SET item_id = excluded.item_id")
			.run(t3ThreadId, itemId);
	}

	/**
	 * Claims a T3 question for posting. Returns the new row id, or undefined when this request was already claimed
	 * (posted, or being posted), so no question is posted twice.
	 */
	claimQuestion(input: { t3ThreadId: string; requestId: string; channel: string; threadTs: string; runId: string }): number | undefined {
		const result = this.db
			.query("INSERT OR IGNORE INTO slack_questions (t3_thread_id, request_id, channel, thread_ts, run_id) VALUES (?, ?, ?, ?, ?)")
			.run(input.t3ThreadId, input.requestId, input.channel, input.threadTs, input.runId);
		return result.changes === 1 ? Number(result.lastInsertRowid) : undefined;
	}

	/** Records the posted message and the questions it shows. */
	setQuestionPosted(id: number, ts: string, questions: PendingQuestion[], state: QuestionState, link?: string): void {
		this.db
			.query("UPDATE slack_questions SET ts = ?, questions = ?, state = ?, link = ? WHERE id = ?")
			.run(ts, JSON.stringify(questions), state, link ?? null, id);
	}

	/** Forgets a claim whose question could not be read or posted, so a later wait can try again. */
	dropQuestion(id: number): void {
		this.db.query("DELETE FROM slack_questions WHERE id = ?").run(id);
	}

	question(id: number): QuestionRow | undefined {
		const row = this.db.query("SELECT * FROM slack_questions WHERE id = ?").get(id) as
			| {
					id: number;
					t3_thread_id: string;
					request_id: string;
					channel: string;
					thread_ts: string;
					ts: string;
					run_id: string;
					questions: string;
					selections: string;
					state: QuestionState;
					link: string | null;
			  }
			| null;
		if (!row) return undefined;
		return {
			id: row.id,
			t3ThreadId: row.t3_thread_id,
			requestId: row.request_id,
			channel: row.channel,
			threadTs: row.thread_ts,
			ts: row.ts,
			runId: row.run_id,
			questions: JSON.parse(row.questions) as PendingQuestion[],
			selections: JSON.parse(row.selections) as Record<string, QuestionSelection>,
			state: row.state,
			...(row.link ? { link: row.link } : {}),
		};
	}

	setQuestionSelections(id: number, selections: Record<string, QuestionSelection>): void {
		this.db.query("UPDATE slack_questions SET selections = ? WHERE id = ?").run(JSON.stringify(selections), id);
	}

	/** True when this T3 request was already claimed for Slack (posted, or being posted). */
	hasQuestion(t3ThreadId: string, requestId: string): boolean {
		return Boolean(this.db.query("SELECT 1 FROM slack_questions WHERE t3_thread_id = ? AND request_id = ?").get(t3ThreadId, requestId));
	}

	/**
	 * Called at boot. A question left `posting` by a stopped process was never posted and would block it forever, so its
	 * claim is dropped; one left `answering` goes back to `open` with no picks, so a click can answer it again. Returns
	 * the reopened questions, whose Slack messages should show their buttons again.
	 */
	recoverQuestions(): QuestionRow[] {
		this.db.query("DELETE FROM slack_questions WHERE state = 'posting'").run();
		const rows = this.db.query("SELECT id FROM slack_questions WHERE state = 'answering'").all() as { id: number }[];
		this.db.query("UPDATE slack_questions SET state = 'open', selections = '{}' WHERE state = 'answering'").run();
		return rows.map((row) => this.question(row.id)).filter((row): row is QuestionRow => Boolean(row));
	}

	/** Moves a question to `to` only from `from`. Returns false when another click got there first. */
	moveQuestion(id: number, from: QuestionState, to: QuestionState): boolean {
		return this.db.query("UPDATE slack_questions SET state = ? WHERE id = ? AND state = ?").run(to, id, from).changes === 1;
	}

	/** The ledger row for an alert fingerprint. */
	alert(fingerprint: string): AlertRow | undefined {
		const row = this.db.query("SELECT * FROM slack_alerts WHERE fingerprint = ?").get(fingerprint) as AlertDbRow | null;
		return row ? alertRow(row) : undefined;
	}

	/**
	 * Starts a fingerprint's ledger entry for a new T3 thread, replacing an entry older than the dedupe window. The
	 * thread and permalink are added by `setAlertThread` once the T3 thread exists.
	 */
	claimAlert(input: { fingerprint: string; sample: string; channel: string; threadTs: string; now: number }): void {
		this.db
			.query(
				`INSERT OR REPLACE INTO slack_alerts (fingerprint, sample, count, first_seen, last_seen, channel, thread_ts)
				VALUES (?, ?, 1, ?, ?, ?, ?)`,
			)
			.run(input.fingerprint, input.sample, input.now, input.now, input.channel, input.threadTs);
	}

	setAlertThread(fingerprint: string, taskId: string, permalink: string | undefined): void {
		this.db.query("UPDATE slack_alerts SET t3_thread_id = ?, permalink = ? WHERE fingerprint = ?").run(taskId, permalink ?? null, fingerprint);
	}

	/** Counts a repeat of an alert. Returns the new count. */
	countAlertRepeat(fingerprint: string, now: number): number {
		const row = this.db
			.query("UPDATE slack_alerts SET count = count + 1, last_seen = ? WHERE fingerprint = ? RETURNING count")
			.get(now, fingerprint) as { count: number } | null;
		return row?.count ?? 0;
	}

	dropAlert(fingerprint: string): void {
		this.db.query("DELETE FROM slack_alerts WHERE fingerprint = ?").run(fingerprint);
	}

	/** Alerts last seen at or after `since` (epoch ms), newest first, at most 500. */
	alerts(since: number): AlertRow[] {
		const rows = this.db
			.query("SELECT * FROM slack_alerts WHERE last_seen >= ? ORDER BY last_seen DESC LIMIT 500")
			.all(since) as AlertDbRow[];
		return rows.map(alertRow);
	}

	/** Returns true the first time an event id is seen (Slack retries deliveries). */
	firstSeen(eventId: string): boolean {
		const result = this.db.query("INSERT OR IGNORE INTO slack_events (event_id) VALUES (?)").run(eventId);
		return result.changes === 1;
	}
}

type AlertDbRow = {
	fingerprint: string;
	sample: string;
	count: number;
	first_seen: number;
	last_seen: number;
	channel: string;
	thread_ts: string;
	permalink: string | null;
	t3_thread_id: string | null;
};

function alertRow(row: AlertDbRow): AlertRow {
	return {
		fingerprint: row.fingerprint,
		sample: row.sample,
		count: row.count,
		firstSeen: row.first_seen,
		lastSeen: row.last_seen,
		channel: row.channel,
		threadTs: row.thread_ts,
		...(row.permalink ? { permalink: row.permalink } : {}),
		...(row.t3_thread_id ? { taskId: row.t3_thread_id } : {}),
	};
}
