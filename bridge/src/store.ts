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

/** A run the waiter still has to see settle. `runId` is "" when T3 did not say which run it was. */
export type WaitRun = { seq: number; t3ThreadId: string; runId: string };

/** A Slack message that was forwarded to a run and wears the 👀 reaction until that run's answer is posted. */
export type WaitMessage = { channel: string; ts: string; runId: string };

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

	/** Adds a run to wait for; a run already known (a steered message) is not added twice. */
	addWaitRun(t3ThreadId: string, runId: string): void {
		this.db.query("INSERT OR IGNORE INTO slack_wait_runs (t3_thread_id, run_id) VALUES (?, ?)").run(t3ThreadId, runId);
	}

	/** The oldest run of a wait that has not settled yet. */
	nextWaitRun(t3ThreadId: string): WaitRun | undefined {
		const row = this.db
			.query("SELECT seq, run_id FROM slack_wait_runs WHERE t3_thread_id = ? ORDER BY seq LIMIT 1")
			.get(t3ThreadId) as { seq: number; run_id: string } | null;
		return row ? { seq: row.seq, t3ThreadId, runId: row.run_id } : undefined;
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

	/** Returns true the first time an event id is seen (Slack retries deliveries). */
	firstSeen(eventId: string): boolean {
		const result = this.db.query("INSERT OR IGNORE INTO slack_events (event_id) VALUES (?)").run(eventId);
		return result.changes === 1;
	}
}
