import { afterAll, describe, expect, test } from "bun:test";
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

/** Stands in for T3's signed upload route: 204 for `tok.sig`, 404 for any other token, like an invalid signature. */
const uploads: { path: string; length: string | null; type: string | null; bytes: number[]; auth: string | null }[] = [];
const t3Http = Bun.serve({
	port: 0,
	async fetch(request) {
		const path = new URL(request.url).pathname;
		const bytes = [...new Uint8Array(await request.arrayBuffer())];
		uploads.push({ path, length: request.headers.get("content-length"), type: request.headers.get("content-type"), bytes, auth: request.headers.get("authorization") });
		return new Response(null, { status: path.endsWith("/tok.sig") ? 204 : 404 });
	},
});
afterAll(() => t3Http.stop(true));

describe("Tasks", () => {
	function tasksWith(answer: (name: string, args: Record<string, unknown>) => unknown) {
		const calls: { name: string; args: Record<string, unknown> }[] = [];
		const t3 = {
			async call(name: string, args: Record<string, unknown>) {
				calls.push({ name, args });
				return answer(name, args);
			},
		} as unknown as T3Client;
		return { calls, tasks: new Tasks(t3, { waitTimeoutMs: 60_000, t3McpUrl: `http://127.0.0.1:${t3Http.port}/mcp` } as Config) };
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

	test("waitForResult asks T3 to wait at most 45 s per call", async () => {
		const { tasks, calls } = tasksWith((name) =>
			name === "t3_thread_wait" ? { runId: "r1", status: "completed", timedOut: false } : { items: [], hasMore: false, nextPosition: null },
		);
		await tasks.waitForResult("t", { runId: "r1", timeoutMs: 2 * 60 * 60_000 });
		expect(calls[0]).toMatchObject({ name: "t3_thread_wait", args: { timeoutMs: 45_000 } });
	});

	test("waitForResult pauses, doubling up to 15 s, when T3 keeps answering still running at once", async () => {
		const calls: string[] = [];
		let waits = 0;
		const t3 = {
			async call(name: string) {
				calls.push(name);
				if (name === "t3_thread_wait") return ++waits <= 7 ? { runId: "r1", status: "queued", timedOut: false } : { runId: "r1", status: "completed", timedOut: false };
				return { items: [], hasMore: false, nextPosition: null };
			},
		} as unknown as T3Client;
		const sleeps: number[] = [];
		const tasks = new Tasks(t3, { waitTimeoutMs: 60 * 60_000 } as Config, {
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		const result = await tasks.waitForResult("t", { runId: "r1" });
		expect(result).toMatchObject({ status: "completed", timedOut: false });
		expect(waits).toBe(8);
		expect(sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000]);
	});

	test("waitForResult does not pause after a wait call that really waited", async () => {
		let waits = 0;
		const t3 = {
			async call(name: string) {
				if (name !== "t3_thread_wait") return { items: [], hasMore: false, nextPosition: null };
				if (++waits === 1) await Bun.sleep(1_050);
				return waits <= 1 ? { runId: "r1", status: "running", timedOut: true } : { runId: "r1", status: "completed", timedOut: false };
			},
		} as unknown as T3Client;
		const sleeps: number[] = [];
		const tasks = new Tasks(t3, { waitTimeoutMs: 60_000 } as Config, { sleep: async (ms) => void sleeps.push(ms) });
		expect((await tasks.waitForResult("t", { runId: "r1" })).status).toBe("completed");
		expect(sleeps).toEqual([]);
	});

	test("thread reads the title, status and link once", async () => {
		const { tasks, calls } = tasksWith(() => ({ thread: { threadId: "t", title: "Fix", status: "idle", link: "https://t3/t" } }));
		expect(await tasks.thread("t")).toMatchObject({ threadId: "t", title: "Fix", status: "idle", link: "https://t3/t" });
		expect(calls).toHaveLength(1);
	});

	test("uploadAttachment prepares an upload, POSTs the exact bytes to the relative URL, and returns the attachment", async () => {
		const { tasks, calls } = tasksWith((name, args) => {
			if (name !== "t3_attachment_prepare_upload") throw new Error(name);
			const upload = args.upload as { sizeBytes: number };
			return { attachmentId: `pending-${upload.sizeBytes}`, relativeUrl: "/api/attachments/upload/tok.sig", expiresAt: 1, uploadUrl: "https://elsewhere.invalid/x" };
		});
		const png = await tasks.uploadAttachment({ name: "shot.png", mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]) });
		expect(png).toEqual({ type: "image", id: "pending-3", name: "shot.png", mimeType: "image/png", sizeBytes: 3 });
		expect(calls[0]?.args).toEqual({ upload: { type: "image", name: "shot.png", mimeType: "image/png", sizeBytes: 3 } });
		expect(uploads.at(-1)).toEqual({ path: "/api/attachments/upload/tok.sig", length: "3", type: "image/png", bytes: [1, 2, 3], auth: null });
		const pdf = await tasks.uploadAttachment({ name: "spec.pdf", mimeType: "application/pdf", bytes: new Uint8Array([9, 9]) });
		expect(pdf.type).toBe("file");
		const svg = await tasks.uploadAttachment({ name: "logo.svg", mimeType: "image/svg+xml", bytes: new Uint8Array([7]) });
		expect(svg.type).toBe("file");
	});

	test("uploadAttachment fails when T3 refuses the bytes", async () => {
		const { tasks } = tasksWith(() => ({ attachmentId: "pending-x", relativeUrl: "/api/attachments/upload/bad", expiresAt: 1 }));
		await expect(tasks.uploadAttachment({ name: "a.bin", mimeType: "", bytes: new Uint8Array([1]) })).rejects.toThrow("HTTP 404");
	});

	test("start passes attachments to t3_thread_launch; sendAttachments uses t3_thread_send_attachments", async () => {
		const attachment = { type: "file" as const, id: "pending-1", name: "a.zip", mimeType: "application/zip", sizeBytes: 4 };
		const { tasks, calls } = tasksWith((name) => {
			if (name === "t3_project_list") return { projects: [{ id: "p1", title: "web" }] };
			if (name === "t3_thread_launch") return { threadId: "t", runId: "r1" };
			return { threadId: "t", runId: "r2", status: "queued", messageId: "m" };
		});
		await tasks.start({ project: "web", message: "hi", title: "Hi", attachments: [attachment] });
		expect(calls.find((c) => c.name === "t3_thread_launch")?.args).toMatchObject({ title: "Hi", message: "hi", attachments: [attachment] });
		expect(await tasks.sendAttachments("t", "see file", [attachment])).toMatchObject({ runId: "r2", status: "queued" });
		expect(calls.at(-1)).toEqual({ name: "t3_thread_send_attachments", args: { threadId: "t", message: "see file", attachments: [attachment] } });
	});

	test("with no project and no DEFAULT_PROJECT the error lists the known projects", async () => {
		const { tasks } = tasksWith(() => ({ projects: [{ id: "p1", title: "web" }, { id: "p2", title: "api" }] }));
		await expect(tasks.resolveProject(undefined)).rejects.toThrow("Known: web, api");
	});

	test("pending requests: list ids, read questions defensively, respond with answers by question id", async () => {
		const { tasks, calls } = tasksWith((_name, args) => {
			if (args.action === "list") return { requestIds: ["req-1", 7, ""] };
			if (args.action === "read") {
				return {
					requestId: "req-1",
					questions: [
						{ id: "q1", header: "Env", question: "Where?", options: [{ label: "Staging", description: "Safe" }, { label: "Prod", description: "Prod", value: "prod" }, { label: "" }], multiSelect: false },
						{ id: "q2", question: "Which areas?", options: [{ label: "API", description: "API" }], multiSelect: true, allowCustomAnswer: true },
						{ header: "no id" },
					],
				};
			}
			return { sequence: 12 };
		});
		expect(await tasks.pendingRequests("thr:1")).toEqual(["req-1"]);
		expect(await tasks.readPendingRequest("thr:1", "req-1")).toEqual([
			{ id: "q1", header: "Env", question: "Where?", options: [{ label: "Staging", description: "Safe" }, { label: "Prod", description: "Prod", value: "prod" }] },
			{ id: "q2", question: "Which areas?", options: [{ label: "API", description: "API" }], multiSelect: true, allowCustomAnswer: true },
		]);
		await tasks.respondPendingRequest("thr:1", "req-1", { q1: "prod" });
		expect(calls.map((c) => c.args)).toEqual([
			{ action: "list", threadId: "thr:1" },
			{ action: "read", threadId: "thr:1", requestId: "req-1" },
			{ action: "respond", threadId: "thr:1", requestId: "req-1", answers: { q1: "prod" } },
		]);
		expect(calls.every((c) => c.name === "t3_pending_request")).toBe(true);
	});

	test("listThreads makes one t3_thread_list call across projects", async () => {
		const { tasks, calls } = tasksWith(() => ({
			threads: [{ threadId: "a", title: "A", status: "running", link: "https://t3/a", latestRunId: "r1" }, { title: "no id" }],
			nextCursor: null,
			total: 2,
		}));
		expect(await tasks.listThreads()).toEqual([{ threadId: "a", title: "A", status: "running", link: "https://t3/a", latestRunId: "r1" }]);
		expect(calls).toEqual([{ name: "t3_thread_list", args: { allProjects: true, limit: 100 } }]);
	});

	test("interrupt stops the thread like its Stop button", async () => {
		const { tasks, calls } = tasksWith(() => ({ threadId: "t", runId: "r1", status: "interrupt_requested" }));
		expect(await tasks.interrupt("t")).toEqual({ status: "interrupt_requested", runId: "r1" });
		expect(calls[0]?.args).toMatchObject({ threadId: "t", stop: true });
	});
});
