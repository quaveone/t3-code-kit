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

	test("remembers the last posted assistant item", () => {
		const store = new Store(":memory:");
		expect(store.lastPostedItem("t")).toBeUndefined();
		store.setLastPostedItem("t", "i1");
		store.setLastPostedItem("t", "i2");
		expect(store.lastPostedItem("t")).toBe("i2");
	});
});
