import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.ts";

const dir = mkdtempSync(join(tmpdir(), "bridge-store-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("Store", () => {
	test("migrates a database from before thread modes and keeps its links as `all`", () => {
		const path = join(dir, "old.sqlite");
		const old = new Database(path, { create: true });
		old.exec(
			`CREATE TABLE slack_threads (channel TEXT NOT NULL, thread_ts TEXT NOT NULL, t3_thread_id TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (channel, thread_ts))`,
		);
		old.query("INSERT INTO slack_threads (channel, thread_ts, t3_thread_id) VALUES ('C1', '1.0', 'thread-1')").run();
		old.close();

		const store = new Store(path);
		expect(store.slackThread("C1", "1.0")).toEqual({ t3ThreadId: "thread-1", mode: "all" });
		expect(store.t3ThreadFor("C1", "1.0")).toBe("thread-1");
		// Opening again does not try to add the column twice.
		expect(new Store(path).slackThread("C1", "1.0")?.mode).toBe("all");
	});

	test("links threads with a mode and changes it", () => {
		const store = new Store(":memory:");
		store.linkSlackThread("C1", "1.0", "thread-1", "mentions");
		expect(store.slackThread("C1", "1.0")?.mode).toBe("mentions");
		expect(store.setThreadMode("C1", "1.0", "all")).toBe("mentions");
		expect(store.slackThread("C1", "1.0")?.mode).toBe("all");
		expect(store.setThreadMode("C1", "9.9", "all")).toBeUndefined();
		store.linkSlackThread("C1", "1.0", "thread-2");
		expect(store.slackThread("C1", "1.0")).toEqual({ t3ThreadId: "thread-2", mode: "all" });
	});

	test("an old database gains last_ts; the last forwarded ts only moves forward", () => {
		const path = join(dir, "before-last-ts.sqlite");
		const old = new Database(path, { create: true });
		old.exec(
			`CREATE TABLE slack_threads (channel TEXT NOT NULL, thread_ts TEXT NOT NULL, t3_thread_id TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now')), mode TEXT NOT NULL DEFAULT 'all', PRIMARY KEY (channel, thread_ts))`,
		);
		old.query("INSERT INTO slack_threads (channel, thread_ts, t3_thread_id, mode) VALUES ('C1', '1.0', 'thread-1', 'mentions')").run();
		old.close();
		const store = new Store(path);
		expect(store.slackThread("C1", "1.0")).toEqual({ t3ThreadId: "thread-1", mode: "mentions" });
		store.setLastForwarded("C1", "1.0", "1700000000.000200");
		store.setLastForwarded("C1", "1.0", "1700000000.000100");
		expect(store.slackThread("C1", "1.0")?.lastTs).toBe("1700000000.000200");
		store.setLastForwarded("C1", "1.0", "1700000001.000001");
		expect(new Store(path).slackThread("C1", "1.0")).toEqual({ t3ThreadId: "thread-1", mode: "mentions", lastTs: "1700000001.000001" });
		store.setLastForwarded("C1", "9.9", "1.0");
		expect(store.slackThread("C1", "9.9")).toBeUndefined();
	});

	test("records the bridge's posts", () => {
		const store = new Store(":memory:");
		store.recordBotPost("C1", "2.0", "1.0");
		store.recordBotPost("C1", "3.0", "3.0");
		expect(store.threadOfBotPost("C1", "2.0")).toBe("1.0");
		expect(store.threadOfBotPost("C1", "3.0")).toBe("3.0");
		expect(store.threadOfBotPost("C1", "4.0")).toBeUndefined();
	});

	test("keeps waits, their runs in order, and their messages", () => {
		const store = new Store(":memory:");
		store.upsertWait({ t3ThreadId: "t", channel: "C1", threadTs: "1.0", deadline: 100 });
		store.upsertWait({ t3ThreadId: "t", channel: "C2", threadTs: "2.0", deadline: 999 });
		expect(store.wait("t")).toEqual({ t3ThreadId: "t", channel: "C2", threadTs: "2.0", deadline: 100 });
		store.addWaitRun("t", "r1");
		store.addWaitRun("t", "r2");
		store.addWaitRun("t", "r1");
		const first = store.nextWaitRun("t");
		expect(first?.runId).toBe("r1");
		expect(store.hasWaitRunAfter("t", first?.seq ?? 0)).toBe(true);
		store.addWaitMessage("t", { channel: "C1", ts: "1.1", runId: "r1" });
		store.addWaitMessage("t", { channel: "C1", ts: "1.2", runId: "r2" });
		expect(store.takeWaitMessages("t", "r1")).toEqual([{ channel: "C1", ts: "1.1", runId: "r1" }]);
		expect(store.takeWaitMessages("t", "r1")).toEqual([]);
		store.doneWaitRun(first?.seq ?? 0);
		expect(store.nextWaitRun("t")?.runId).toBe("r2");
		store.setWaitDeadline("t", 500);
		expect(store.waits().map((w) => w.deadline)).toEqual([500]);
		store.endWait("t");
		expect(store.wait("t")).toBeUndefined();
		expect(store.nextWaitRun("t")).toBeUndefined();
		expect(store.takeWaitMessages("t", "r2")).toEqual([]);
	});

	test("an old database gains per-run answer targets; the first registration of a run keeps its target", () => {
		const path = join(dir, "before-run-targets.sqlite");
		const old = new Database(path, { create: true });
		old.exec(
			`CREATE TABLE slack_wait_runs (seq INTEGER PRIMARY KEY AUTOINCREMENT, t3_thread_id TEXT NOT NULL, run_id TEXT NOT NULL,
			UNIQUE (t3_thread_id, run_id))`,
		);
		old.query("INSERT INTO slack_wait_runs (t3_thread_id, run_id) VALUES ('t', 'r0')").run();
		old.close();
		const store = new Store(path);
		expect(store.nextWaitRun("t")).toEqual({ seq: 1, t3ThreadId: "t", runId: "r0" });
		store.addWaitRun("t", "r1", { channel: "C1", threadTs: "1.0" });
		store.addWaitRun("t", "r1", { channel: "C2", threadTs: "2.0" });
		store.doneWaitRun(1);
		expect(new Store(path).nextWaitRun("t")).toMatchObject({ runId: "r1", target: { channel: "C1", threadTs: "1.0" } });
		store.addWaitMessage("t", { channel: "C1", ts: "1.1", runId: "r1" });
		store.addWaitMessage("t", { channel: "C2", ts: "2.1", runId: "r2" });
		expect(store.takeAllWaitMessages("t")).toEqual([
			{ channel: "C1", ts: "1.1", runId: "r1" },
			{ channel: "C2", ts: "2.1", runId: "r2" },
		]);
		expect(store.takeAllWaitMessages("t")).toEqual([]);
	});

	test("remembers the last posted assistant item", () => {
		const store = new Store(":memory:");
		expect(store.lastPostedItem("t")).toBeUndefined();
		store.setLastPostedItem("t", "i1");
		store.setLastPostedItem("t", "i2");
		expect(store.lastPostedItem("t")).toBe("i2");
	});

	test("an existing database gains the question and alert tables and keeps its links", () => {
		const path = join(dir, "before-slice-c.sqlite");
		new Store(path).linkSlackThread("C1", "1.0", "thread-1", "mentions");
		const db = new Database(path);
		db.exec("DROP TABLE slack_questions; DROP TABLE slack_alerts");
		db.close();
		const store = new Store(path);
		expect(store.slackThread("C1", "1.0")).toEqual({ t3ThreadId: "thread-1", mode: "mentions" });
		expect(store.claimQuestion({ t3ThreadId: "t", requestId: "r", channel: "C1", threadTs: "1.0", runId: "run" })).toBeNumber();
		expect(store.alerts(0)).toEqual([]);
	});

	test("claims a question once and moves its state only from the expected one", () => {
		const store = new Store(":memory:");
		const input = { t3ThreadId: "thr:1", requestId: "req-1", channel: "C1", threadTs: "1.0", runId: "run-1" };
		const id = store.claimQuestion(input) as number;
		expect(id).toBeNumber();
		expect(store.claimQuestion(input)).toBeUndefined();
		expect(store.claimQuestion({ ...input, requestId: "req-2" })).toBeNumber();
		const questions = [{ id: "q", question: "Which?", options: [{ label: "A" }] }];
		store.setQuestionPosted(id, "2.0", questions, "open", "https://t3/x");
		store.setQuestionSelections(id, { 0: { option: 0, user: "U1" } });
		expect(store.question(id)).toEqual({
			id,
			...input,
			ts: "2.0",
			questions,
			selections: { 0: { option: 0, user: "U1" } },
			state: "open",
			link: "https://t3/x",
		});
		expect(store.moveQuestion(id, "open", "answering")).toBe(true);
		expect(store.moveQuestion(id, "open", "answering")).toBe(false);
		store.dropQuestion(id);
		expect(store.question(id)).toBeUndefined();
		// A dropped claim can be claimed again.
		expect(store.claimQuestion(input)).toBeNumber();
	});

	test("keeps the alert ledger", () => {
		const store = new Store(":memory:");
		store.claimAlert({ fingerprint: "f1", sample: "disk full", channel: "C1", threadTs: "1.0", now: 1_000 });
		expect(store.countAlertRepeat("f1", 2_000)).toBe(2);
		store.setAlertThread("f1", "thr:1", "https://acme.slack.com/archives/C1/p10");
		expect(store.alert("f1")).toEqual({
			fingerprint: "f1",
			sample: "disk full",
			count: 2,
			firstSeen: 1_000,
			lastSeen: 2_000,
			channel: "C1",
			threadTs: "1.0",
			permalink: "https://acme.slack.com/archives/C1/p10",
			taskId: "thr:1",
		});
		store.claimAlert({ fingerprint: "f2", sample: "oom", channel: "C1", threadTs: "3.0", now: 3_000 });
		expect(store.alerts(1_500).map((a) => a.fingerprint)).toEqual(["f2", "f1"]);
		expect(store.alerts(2_500).map((a) => a.fingerprint)).toEqual(["f2"]);
		// A new claim replaces an old entry (the window passed).
		store.claimAlert({ fingerprint: "f1", sample: "disk full", channel: "C1", threadTs: "4.0", now: 4_000 });
		expect(store.alert("f1")).toMatchObject({ count: 1, threadTs: "4.0", firstSeen: 4_000 });
		expect(store.alert("f1")?.taskId).toBeUndefined();
		store.dropAlert("f1");
		expect(store.alert("f1")).toBeUndefined();
		expect(store.countAlertRepeat("f1", 5_000)).toBe(0);
	});

	test("lists the newest linked Slack threads", () => {
		const store = new Store(":memory:");
		store.linkSlackThread("C1", "1.0", "a");
		store.linkSlackThread("C1", "2.0", "b", "mentions");
		store.linkSlackThread("C2", "3.0", "c");
		expect(store.recentSlackThreads(2).map((row) => [row.channel, row.threadTs, row.t3ThreadId, row.mode])).toEqual([
			["C2", "3.0", "c", "all"],
			["C1", "2.0", "b", "mentions"],
		]);
	});
});
