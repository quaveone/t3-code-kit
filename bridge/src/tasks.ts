import type { Config } from "./config.ts";
import type { PendingQuestion } from "./store.ts";
import type { T3Client } from "./t3-client.ts";

type Project = { id: string; title: string; workspaceRoot?: string };

type ThreadItem = {
	itemId: string;
	type: string;
	/** Missing on older T3 servers. */
	runId?: string | null;
	createdBy?: string | null;
	text?: string | null;
	textTruncated?: boolean;
	nextTextOffset?: number | null;
};
type ThreadPage = { thread?: { link?: string | null }; items?: ThreadItem[]; nextPosition?: number | null; hasMore?: boolean };

export type TaskRequest = {
	project?: string;
	message: string;
	title?: string;
	/** Run in a new worktree from this ref. `null` runs in the project checkout. */
	baseRef?: string | null;
	clientRequestId?: string;
	/** Files already uploaded with `uploadAttachment` (at most 8). */
	attachments?: T3Attachment[];
};

/** An uploaded file as `t3_thread_launch` and `t3_thread_send_attachments` take it. */
export type T3Attachment = { type: "image" | "file"; id: string; name: string; mimeType: string; sizeBytes: number };

/** Image types T3 sends to the model as images; any other file goes as a `file` attachment. */
const IMAGE_MIME_TYPES = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** What `t3_thread_send` reports. Older T3 servers may leave out `runId` and `delivery`. */
export type SendResult = {
	runId?: string;
	delivery?: "started" | "queued" | "steered" | "restarted" | string;
	status?: string;
	raw: unknown;
};

/** A run's outcome as the Slack waiter and `POST /v1/tasks/:id/wait` see it. */
export type WaitResult = {
	status: string;
	reply: string;
	link?: string;
	/** The assistant item `reply` came from, so a caller can skip an answer it already posted. */
	itemId?: string;
	runId?: string;
	/** True when the run was still going when the time ran out. */
	timedOut: boolean;
};

/** One thread's summary from a single `t3_thread_read`. */
export type ThreadSummary = {
	threadId: string;
	title?: string;
	status?: string;
	link?: string;
	latestRunId?: string;
	activeRunId?: string;
	pendingRequestCount?: number;
};

/** A `t3_thread_wait` that came back still running sooner than this did not really wait. */
const QUICK_WAIT_MS = 1_000;
/** Pauses after such quick returns start here and double up to this. */
const QUICK_WAIT_MAX_DELAY_MS = 15_000;
/** Longest single `t3_thread_wait` T3 accepts (T3 0.1.16 rejects more than 45 s); longer waits loop. */
const WAIT_SLICE_MAX_MS = 45_000;

/** Task operations shared by the REST API and Slack. A task is a T3 thread. */
export class Tasks {
	private sleep: (ms: number) => Promise<unknown>;

	constructor(
		private t3: T3Client,
		private config: Config,
		/** `sleep` is injectable so tests do not wait for real. */
		options: { sleep?: (ms: number) => Promise<unknown> } = {},
	) {
		this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
	}

	async projects(): Promise<Project[]> {
		const result = (await this.t3.call("t3_project_list", { limit: 100 })) as {
			projects?: Project[];
			items?: Project[];
		};
		return result.projects ?? result.items ?? [];
	}

	/** Clones `owner/name` from GitHub into the T3 server and registers it as a project. */
	async addProject(repository: string, title?: string): Promise<Project> {
		if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new UserError("`repository` must look like owner/name.");
		const name = title ?? repository.split("/")[1] ?? repository;
		const existing = (await this.projects()).find((p) => p.title === name);
		if (existing) return existing;
		const destinationPath = `${this.config.reposRoot}/${name}`;
		await this.t3.call(
			"t3_project_clone",
			{ provider: "github", repository, destinationPath, protocol: "https" },
			10 * 60 * 1000,
		);
		return (await this.t3.call("t3_project_create", {
			title: name,
			workspaceRoot: destinationPath,
			defaultModelSelection: this.config.modelSelection,
		})) as Project;
	}

	/** Resolves a project by id or case-insensitive title, falling back to DEFAULT_PROJECT. */
	async resolveProject(nameOrId: string | undefined): Promise<Project> {
		const wanted = (nameOrId ?? this.config.defaultProject)?.toLowerCase();
		const projects = await this.projects();
		if (!wanted) {
			throw new UserError(
				`No project given and DEFAULT_PROJECT is not set. Name one as \`[project]\`. Known: ${projects.map((p) => p.title).join(", ")}`,
			);
		}
		const match = projects.find((p) => p.id.toLowerCase() === wanted || p.title.toLowerCase() === wanted);
		if (!match) {
			throw new UserError(`Unknown project "${nameOrId}". Known: ${projects.map((p) => p.title).join(", ")}`);
		}
		return match;
	}

	async start(
		request: TaskRequest,
	): Promise<{ taskId: string; projectId: string; title: string; link?: string; runId?: string; raw: unknown }> {
		const project = await this.resolveProject(request.project);
		const baseRef = request.baseRef === undefined ? this.config.defaultBaseRef : request.baseRef;
		const title = request.title ?? request.message.split("\n")[0]?.slice(0, 80) ?? "Task";
		const raw = await this.t3.call("t3_thread_launch", {
			projectId: project.id,
			title,
			message: request.message,
			modelSelection: this.config.modelSelection,
			runtimeMode: this.config.runtimeMode,
			...(baseRef ? { workspaceStrategy: { type: "worktree", baseRef, startFromOrigin: true } } : {}),
			...(request.clientRequestId ? { clientRequestId: request.clientRequestId } : {}),
			...(request.attachments?.length ? { attachments: request.attachments } : {}),
		});
		const taskId = threadIdOf(raw);
		if (!taskId) throw new Error(`T3 did not return a thread id: ${JSON.stringify(raw).slice(0, 300)}`);
		return { taskId, projectId: project.id, title, link: linkOf(raw), runId: stringField(raw, "runId"), raw };
	}

	async send(taskId: string, message: string): Promise<SendResult> {
		const raw = await this.t3.call("t3_thread_send", { threadId: taskId, message, mode: "auto" });
		return {
			runId: stringField(raw, "runId"),
			delivery: stringField(raw, "delivery"),
			status: stringField(raw, "status"),
			raw,
		};
	}

	/**
	 * Sends a follow-up with uploaded files through `t3_thread_send_attachments` (always mode `auto`). It returns the
	 * run like `send` but no `delivery`.
	 */
	async sendAttachments(taskId: string, message: string, attachments: T3Attachment[]): Promise<SendResult> {
		const raw = await this.t3.call("t3_thread_send_attachments", { threadId: taskId, message, attachments });
		return { runId: stringField(raw, "runId"), status: stringField(raw, "status"), raw };
	}

	/**
	 * Uploads one file to T3: `t3_attachment_prepare_upload` signs an upload URL, the exact bytes are POSTed there
	 * (the signed URL is the credential; T3 does not ask for the OAuth token on that route), and the returned
	 * attachment goes on a launch or `sendAttachments`. The relative URL is resolved against T3_MCP_URL, which the
	 * bridge knows it can reach; T3's absolute `uploadUrl` is the fallback.
	 */
	async uploadAttachment(file: { name: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> }): Promise<T3Attachment> {
		const sizeBytes = file.bytes.byteLength;
		const mimeType = (file.mimeType.trim() || "application/octet-stream").slice(0, 100);
		const type = IMAGE_MIME_TYPES.has(mimeType.toLowerCase()) && sizeBytes <= MAX_IMAGE_BYTES ? "image" : "file";
		const name = file.name.trim().slice(0, 255) || "file";
		const prepared = await this.t3.call("t3_attachment_prepare_upload", { upload: { type, name, mimeType, sizeBytes } });
		const id = stringField(prepared, "attachmentId");
		const relativeUrl = stringField(prepared, "relativeUrl");
		const uploadUrl = relativeUrl ? new URL(relativeUrl, this.config.t3McpUrl).toString() : stringField(prepared, "uploadUrl");
		if (!id || !uploadUrl) throw new Error("T3 did not return an upload URL");
		const response = await fetch(uploadUrl, {
			method: "POST",
			headers: { "Content-Type": mimeType, "Content-Length": String(sizeBytes) },
			body: file.bytes,
		});
		if (!response.ok) throw new Error(`T3 refused the upload (HTTP ${response.status})`);
		return { type, id, name, mimeType, sizeBytes };
	}

	/** One `t3_thread_read` for a thread's title, status and link. Throws when T3 does not know the thread. */
	async thread(taskId: string): Promise<ThreadSummary> {
		const result = (await this.t3.call("t3_thread_read", { threadId: taskId, limit: 1 })) as ThreadPage;
		const thread = (result?.thread ?? {}) as Record<string, unknown>;
		return {
			threadId: typeof thread.threadId === "string" ? thread.threadId : taskId,
			title: stringField(thread, "title"),
			status: stringField(thread, "status"),
			link: stringField(thread, "link"),
			latestRunId: stringField(thread, "latestRunId"),
			activeRunId: stringField(thread, "activeRunId"),
			pendingRequestCount: typeof thread.pendingRequestCount === "number" ? thread.pendingRequestCount : undefined,
		};
	}

	/** Stops the thread like its Stop button: interrupts the running turn and holds queued messages. */
	async interrupt(taskId: string, reason?: string): Promise<{ status: string; runId?: string }> {
		const raw = await this.t3.call("t3_thread_interrupt", {
			threadId: taskId,
			stop: true,
			...(reason ? { reason } : {}),
		});
		return { status: stringField(raw, "status") ?? "unknown", runId: stringField(raw, "runId") };
	}

	/** The ids of a thread's pending user questions (`t3_pending_request list`). Permission approvals are not listed. */
	async pendingRequests(taskId: string): Promise<string[]> {
		const raw = (await this.t3.call("t3_pending_request", { action: "list", threadId: taskId })) as { requestIds?: unknown };
		return Array.isArray(raw?.requestIds) ? raw.requestIds.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
	}

	/** One pending request's questions (`t3_pending_request read`), reduced to the fields the bridge shows. */
	async readPendingRequest(taskId: string, requestId: string): Promise<PendingQuestion[]> {
		const raw = (await this.t3.call("t3_pending_request", { action: "read", threadId: taskId, requestId })) as { questions?: unknown };
		if (!Array.isArray(raw?.questions)) return [];
		return raw.questions.flatMap((entry): PendingQuestion[] => {
			if (!entry || typeof entry !== "object") return [];
			const q = entry as Record<string, unknown>;
			if (typeof q.id !== "string" || typeof q.question !== "string") return [];
			const options = Array.isArray(q.options)
				? q.options.flatMap((option): PendingQuestion["options"] => {
						if (!option || typeof option !== "object") return [];
						const o = option as Record<string, unknown>;
						if (typeof o.label !== "string" || !o.label.trim()) return [];
						return [
							{
								label: o.label,
								...(typeof o.description === "string" ? { description: o.description } : {}),
								...(typeof o.value === "string" ? { value: o.value } : {}),
							},
						];
					})
				: [];
			return [
				{
					id: q.id,
					question: q.question,
					options,
					...(typeof q.header === "string" ? { header: q.header } : {}),
					...(q.multiSelect === true ? { multiSelect: true } : {}),
					...(typeof q.allowCustomAnswer === "boolean" ? { allowCustomAnswer: q.allowCustomAnswer } : {}),
				},
			];
		});
	}

	/**
	 * Answers a pending request (`t3_pending_request respond`). `answers` is keyed by question id; T3's own UI sends
	 * the chosen option's `value`, or its `label` when it has none, and an array for a multi-select question.
	 */
	async respondPendingRequest(taskId: string, requestId: string, answers: Record<string, string | string[]>): Promise<void> {
		await this.t3.call("t3_pending_request", { action: "respond", threadId: taskId, requestId, answers });
	}

	/** The newest threads across all projects with their title, status and link, from one `t3_thread_list` call. */
	async listThreads(limit = 100): Promise<ThreadSummary[]> {
		const raw = (await this.t3.call("t3_thread_list", { allProjects: true, limit })) as { threads?: unknown };
		if (!Array.isArray(raw?.threads)) return [];
		return raw.threads.flatMap((entry): ThreadSummary[] => {
			const threadId = stringField(entry, "threadId");
			if (!threadId) return [];
			return [
				{
					threadId,
					title: stringField(entry, "title"),
					status: stringField(entry, "status"),
					link: stringField(entry, "link"),
					latestRunId: stringField(entry, "latestRunId"),
				},
			];
		});
	}

	/**
	 * Returns the thread and its newest `limit` messages. T3 pages oldest first, so this walks to the end
	 * cheaply (1 character per item) and then reads the newest items in full.
	 */
	async read(
		taskId: string,
		limit = 6,
		expand: (item: ThreadItem) => boolean = () => true,
	): Promise<{ thread: unknown; items: ThreadItem[] }> {
		let afterPosition: number | undefined;
		let thread: unknown;
		let tail: ThreadItem[] = [];
		for (let page = 0; page < 100; page++) {
			const result = (await this.t3.call("t3_thread_read", {
				threadId: taskId,
				limit: 100,
				maxCharsPerItem: 1,
				...(afterPosition === undefined ? {} : { afterPosition }),
			})) as ThreadPage;
			thread = result.thread;
			tail = [...tail, ...(result.items ?? [])].slice(-limit);
			if (!result.hasMore || result.nextPosition == null) break;
			afterPosition = result.nextPosition;
		}
		const items = await Promise.all(tail.map((item) => (expand(item) ? this.fullItem(taskId, item) : item)));
		return { thread, items };
	}

	/** Reads one item's full text, following `nextTextOffset` up to a 50k-character cap. */
	private async fullItem(taskId: string, item: ThreadItem): Promise<ThreadItem> {
		let text = "";
		let textOffset: number | null | undefined = 0;
		while (textOffset != null && text.length < 50_000) {
			const result = (await this.t3.call("t3_thread_read", {
				threadId: taskId,
				itemId: item.itemId,
				textOffset,
				maxCharsPerItem: 10_000,
			})) as ThreadPage;
			const part = result.items?.[0];
			if (!part) break;
			text += part.text ?? "";
			textOffset = part.textTruncated ? part.nextTextOffset : null;
		}
		return { ...item, text, textTruncated: false };
	}

	/**
	 * Waits until a run settles (`runId`), or the thread's latest run when none is given, polling T3 in bounded
	 * slices for at most `timeoutMs` (default WAIT_TIMEOUT_MS). The reply is that run's newest assistant message
	 * when T3 tags items with their run, else the thread's newest one.
	 */
	async waitForResult(taskId: string, options: { runId?: string; timeoutMs?: number } = {}): Promise<WaitResult> {
		const deadline = Date.now() + (options.timeoutMs ?? this.config.waitTimeoutMs);
		let last: unknown;
		let timedOut = true;
		let delayMs = QUICK_WAIT_MS;
		while (Date.now() < deadline) {
			const sliceMs = Math.max(1, Math.min(WAIT_SLICE_MAX_MS, deadline - Date.now()));
			const startedAt = Date.now();
			last = await this.t3.call(
				"t3_thread_wait",
				{ threadId: taskId, timeoutMs: sliceMs, ...(options.runId ? { runId: options.runId } : {}) },
				sliceMs + 60 * 1000,
			);
			if (!isStillRunning(last)) {
				timedOut = false;
				break;
			}
			// A wait that returns "still running" at once (for example a queued run held after `stop`) would make this a
			// tight loop against T3, so pause before asking again, longer each time; a call that really waited resets it.
			if (Date.now() - startedAt >= QUICK_WAIT_MS) {
				delayMs = QUICK_WAIT_MS;
				continue;
			}
			const left = deadline - Date.now();
			if (left <= 0) break;
			await this.sleep(Math.min(delayMs, left));
			delayMs = Math.min(delayMs * 2, QUICK_WAIT_MAX_DELAY_MS);
		}
		const runId = stringField(last, "runId") ?? options.runId;
		const read = await this.read(taskId, 12, (item) => item.type === "assistant_message");
		const thread = read.thread as { link?: string | null } | undefined;
		const item = lastAssistantItem(read, runId);
		return {
			status: statusOf(last) ?? "unknown",
			reply: item?.text ?? "(no reply text)",
			link: thread?.link ?? undefined,
			itemId: item?.itemId,
			runId,
			timedOut,
		};
	}
}

export class UserError extends Error {}

function threadIdOf(raw: unknown): string | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const value = raw as Record<string, unknown>;
	if (typeof value.threadId === "string") return value.threadId;
	const thread = value.thread as Record<string, unknown> | undefined;
	if (thread && typeof thread.id === "string") return thread.id;
	return undefined;
}

function stringField(raw: unknown, key: string): string | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const value = (raw as Record<string, unknown>)[key];
	return typeof value === "string" && value ? value : undefined;
}

/** A launch result's T3 link: top level or on its `thread`. */
function linkOf(raw: unknown): string | undefined {
	return stringField(raw, "link") ?? stringField((raw as { thread?: unknown } | undefined)?.thread, "link");
}

function statusOf(raw: unknown): string | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const value = raw as Record<string, unknown>;
	for (const key of ["status", "state"]) if (typeof value[key] === "string") return value[key] as string;
	const run = value.resultRun as Record<string, unknown> | undefined;
	if (run && typeof run.status === "string") return run.status;
	return undefined;
}

function isStillRunning(raw: unknown): boolean {
	if (raw && typeof raw === "object" && (raw as Record<string, unknown>).timedOut === true) return true;
	const status = statusOf(raw);
	return status === "running" || status === "starting" || status === "queued" || status === "preparing";
}

/** Finds the newest assistant message text in a thread read (`type: "assistant_message"`). */
export function lastAssistantText(read: { items?: { type?: string; text?: string | null }[] }): string | undefined {
	return lastAssistantItem(read)?.text ?? undefined;
}

/**
 * The newest assistant message with text. With `runId`, only that run's messages count when T3 tags items with
 * their run; an untagged read (older T3) falls back to the newest message overall.
 */
export function lastAssistantItem<T extends { type?: string; text?: string | null; runId?: string | null }>(
	read: { items?: T[] },
	runId?: string,
): T | undefined {
	const answers = (read.items ?? []).filter((item) => item.type === "assistant_message" && item.text?.trim());
	const tagged = runId !== undefined && answers.some((item) => typeof item.runId === "string");
	const candidates = tagged ? answers.filter((item) => item.runId === runId) : answers;
	return candidates.at(-1);
}
