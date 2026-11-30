import { describe, expect, test } from "bun:test";
import type { Config } from "./config.ts";
import type { T3Client } from "./t3-client.ts";
import { lastAssistantItem, lastAssistantText, Tasks } from "./tasks.ts";

describe("lastAssistantText", () => {
	test("returns the newest assistant text", () => {
		const read = {
			items: [
				{ type: "user_message", text: "do it" },
				{ type: "assistant_message", text: "first" },
				{ type: "assistant_message", text: "final answer" },
			],
		};
		expect(lastAssistantText(read)).toBe("final answer");
	});
	test("returns undefined without assistant messages", () => {
		expect(lastAssistantText({ items: [{ type: "user_message", text: "hi" }] })).toBeUndefined();
	});
});

describe("lastAssistantItem", () => {
	const items = [
		{ itemId: "a", type: "assistant_message", text: "run 1 answer", runId: "r1" },
		{ itemId: "b", type: "assistant_message", text: "run 2 progress", runId: "r2" },
	];
	test("picks the run's own answer when items carry run ids", () => {
		expect(lastAssistantItem({ items }, "r1")?.itemId).toBe("a");
		expect(lastAssistantItem({ items }, "r3")).toBeUndefined();
		expect(lastAssistantItem({ items })?.itemId).toBe("b");
	});
	test("falls back to the newest answer when items carry no run ids", () => {
		const untagged = items.map(({ runId: _, ...item }) => item);
		expect(lastAssistantItem({ items: untagged }, "r1")?.itemId).toBe("b");
	});
});

describe("Tasks", () => {
	function tasksWith(answer: (name: string, args: Record<string, unknown>) => unknown) {
		const calls: { name: string; args: Record<string, unknown> }[] = [];
		const t3 = {
			async call(name: string, args: Record<string, unknown>) {
				calls.push({ name, args });
				return answer(name, args);
			},
		} as unknown as T3Client;
		return { calls, tasks: new Tasks(t3, { waitTimeoutMs: 60_000 } as Config) };
	}

	test("send returns the run id and delivery", async () => {
		const { tasks } = tasksWith(() => ({ threadId: "t", runId: "r2", delivery: "queued", status: "queued" }));
		const sent = await tasks.send("t", "hi");
		expect(sent).toMatchObject({ runId: "r2", delivery: "queued", status: "queued" });
	});

	test("waitForResult waits for one run and returns that run's answer item", async () => {
		const { tasks, calls } = tasksWith((name, args) => {
			if (name === "t3_thread_wait") return { threadId: "t", runId: "r1", status: "completed", timedOut: false };
			if (args.itemId) return { items: [{ itemId: args.itemId, type: "assistant_message", text: `full ${args.itemId}`, runId: "r1" }] };
			return {
				thread: { link: "https://t3/x" },
				items: [
					{ itemId: "a", type: "assistant_message", text: "r", runId: "r1" },
					{ itemId: "b", type: "assistant_message", text: "r", runId: "r2" },
				],
				hasMore: false,
				nextPosition: null,
			};
		});
		const result = await tasks.waitForResult("t", { runId: "r1" });
		expect(calls[0]).toMatchObject({ name: "t3_thread_wait", args: { threadId: "t", runId: "r1" } });
		expect(result).toEqual({ status: "completed", reply: "full a", link: "https://t3/x", itemId: "a", runId: "r1", timedOut: false });
	});

	test("thread reads the title, status and link once", async () => {
		const { tasks, calls } = tasksWith(() => ({ thread: { threadId: "t", title: "Fix", status: "idle", link: "https://t3/t" } }));
		expect(await tasks.thread("t")).toMatchObject({ threadId: "t", title: "Fix", status: "idle", link: "https://t3/t" });
		expect(calls).toHaveLength(1);
	});

	test("interrupt stops the thread like its Stop button", async () => {
		const { tasks, calls } = tasksWith(() => ({ threadId: "t", runId: "r1", status: "interrupt_requested" }));
		expect(await tasks.interrupt("t")).toEqual({ status: "interrupt_requested", runId: "r1" });
		expect(calls[0]?.args).toMatchObject({ threadId: "t", stop: true });
	});
});
