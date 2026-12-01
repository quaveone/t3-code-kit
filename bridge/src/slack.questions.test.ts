import { afterAll, describe, expect, test } from "bun:test";
import type { SlackConfig } from "./config.ts";
import { deliver, type FakePost, fakeSlack, interactionRequest, makeBridge, settle, until } from "./fake-slack.ts";
import { answersFor, buttonable, NOT_ALLOWED_TO_ANSWER, parseButtonValue, questionBlocks, questionText } from "./slack-questions.ts";
import { type PendingQuestion, Store } from "./store.ts";
import type { WaitResult } from "./tasks.ts";

// T3's pending questions as Slack buttons: posted once when a run ends waiting, answered by a click from an allowed
// user, the message updated, and the waiter following the run again.

const slack = fakeSlack();
afterAll(() => slack.server.stop(true));

const envQuestion: PendingQuestion = {
	id: "Which environment?",
	header: "Environment",
	question: "Which environment should I deploy to?",
	options: [
		{ label: "Staging", description: "Safe to break" },
		{ label: "Production", description: "Production", value: "prod" },
	],
};

type Button = { action_id: string; value: string; text: { text: string } };
function buttons(post: FakePost | undefined): Button[] {
	return ((post?.blocks ?? []) as { type: string; elements?: Button[] }[])
		.filter((block) => block.type === "actions")
		.flatMap((block) => block.elements ?? []);
}

function click(post: FakePost, label: string, user = "U1") {
	const button = buttons(post).find((b) => b.text.text === label);
	if (!button) throw new Error(`no button ${label}`);
	return interactionRequest({
		type: "block_actions",
		user: { id: user },
		channel: { id: post.channel },
		container: { channel_id: post.channel, message_ts: post.ts },
		message: { ts: post.ts, thread_ts: post.thread_ts },
		actions: [{ action_id: button.action_id, value: button.value }],
	});
}

/** Starts a T3 thread whose first run ends waiting on `questions`, and returns the posted question message. */
async function askedBridge(channel: string, questions: PendingQuestion[] = [envQuestion], config: Partial<SlackConfig> = {}) {
	const made = makeBridge(slack, config);
	made.state.results.set("run-1", { status: "waiting", reply: "I need one answer first.", itemId: "item-ask" });
	made.state.pending.set("thr:1", new Map([["req-1", questions]]));
	await deliver(made.bridge, { type: "app_mention", user: "U1", text: "<@UBOT> [web] deploy it", channel, ts: "1.0" });
	await settle(made.bridge);
	const question = slack.postsIn(channel).find((post) => post.text.startsWith("T3 asks:") || post.text.startsWith("*T3 asks:"));
	return { ...made, question };
}

const textOf = (blocks: unknown[] | undefined) => JSON.stringify(blocks ?? []);
const lastUpdate = (channel: string) =>
	slack.called("chat.update").filter((body) => body.channel === channel).at(-1) as { channel: string; ts: string; blocks: unknown[] } | undefined;

describe("questions as buttons", () => {
	test("a run that ends waiting posts its question once, with buttons and option descriptions", async () => {
		const { bridge, question } = await askedBridge("CQ1");
		const texts = slack.postsIn("CQ1").map((post) => post.text);
		expect(texts).toContain("*waiting* · https://t3.example/threads/env/thr%3A1\nI need one answer first.");
		expect(question).toMatchObject({ thread_ts: "1.0", text: "T3 asks: Which environment should I deploy to?" });
		expect(buttons(question).map((b) => [b.text.text, b.action_id])).toEqual([
			["Staging", "t3q:0:0"],
			["Production", "t3q:0:1"],
		]);
		const blocks = textOf(question?.blocks);
		expect(blocks).toContain('"text":"Environment"');
		expect(blocks).toContain("*Staging*: Safe to break");
		// A description equal to its label adds nothing.
		expect(blocks).not.toContain("*Production*: Production");
		expect(blocks).toContain("<https://t3.example/threads/env/thr%3A1|Open the T3 thread>");
		// Another wait that ends on the same pending request does not post it again.
		expect(await bridge.questions.postPending({ taskId: "thr:1", channel: "CQ1", threadTs: "1.0", runId: "run-1" })).toBe(0);
		expect(slack.postsIn("CQ1").filter((post) => post.blocks)).toHaveLength(1);
	});

	test("a click by someone not allowed gets an ephemeral refusal and answers nothing", async () => {
		const { bridge, state, question } = await askedBridge("CQ2");
		const response = await bridge.handleInteraction(click(question as FakePost, "Staging", "U9"));
		expect(response.status).toBe(200);
		await until(() => slack.called("chat.postEphemeral").some((body) => body.channel === "CQ2"));
		expect(slack.called("chat.postEphemeral").find((body) => body.channel === "CQ2")).toMatchObject({
			user: "U9",
			text: NOT_ALLOWED_TO_ANSWER,
			thread_ts: "1.0",
		});
		expect(state.responses).toEqual([]);
	});

	test("an allowed click answers T3 with the option's value, shows who chose what, and posts the next answer", async () => {
		const { bridge, state, question } = await askedBridge("CQ3");
		state.results.set("run-1", { status: "completed", reply: "Deployed to production.", itemId: "item-done" });
		const response = await bridge.handleInteraction(click(question as FakePost, "Production"));
		expect(response.status).toBe(200);
		await until(() => slack.postsIn("CQ3").some((post) => post.text.includes("Deployed")));
		await settle(bridge);
		expect(state.responses).toEqual([{ taskId: "thr:1", requestId: "req-1", answers: { "Which environment?": "prod" } }]);
		const update = lastUpdate("CQ3");
		expect(update).toMatchObject({ channel: "CQ3", ts: question?.ts });
		expect(textOf(update?.blocks)).toContain("✅ <@U1> chose *Production*");
		expect(textOf(update?.blocks)).toContain("Answer sent to T3.");
		expect(textOf(update?.blocks)).not.toContain('"type":"actions"');
		expect(slack.postsIn("CQ3").at(-1)?.text).toBe("*completed* · https://t3.example/threads/env/thr%3A1\nDeployed to production.");

		// A later click on the answered question updates the message to say so; T3 is not asked again.
		await bridge.handleInteraction(click(question as FakePost, "Staging"));
		await until(() => textOf(lastUpdate("CQ3")?.blocks).includes("already answered"));
		expect(textOf(lastUpdate("CQ3")?.blocks)).toContain("This question was already answered.");
		expect(textOf(lastUpdate("CQ3")?.blocks)).toContain("✅ <@U1> chose *Production*");
		expect(state.responses).toHaveLength(1);
	});

	test("an option without a value is answered with its label", async () => {
		const { bridge, state, question } = await askedBridge("CQ4");
		await bridge.handleInteraction(click(question as FakePost, "Staging"));
		await until(() => state.responses.length > 0);
		expect(state.responses[0]?.answers).toEqual({ "Which environment?": "Staging" });
		await settle(bridge);
	});

	test("a question T3 already closed updates the message instead of failing", async () => {
		const { bridge, state, question } = await askedBridge("CQ5");
		state.respondError = new Error("T3 tool t3_pending_request failed: The user-input request was already answered.");
		await bridge.handleInteraction(click(question as FakePost, "Staging"));
		await until(() => textOf(lastUpdate("CQ5")?.blocks).includes("no longer has this question open"));
		expect(lastUpdate("CQ5")).toMatchObject({ channel: "CQ5", ts: question?.ts });
		expect(slack.called("chat.postEphemeral").filter((body) => body.channel === "CQ5")).toEqual([]);
	});

	test("when T3 cannot be reached the buttons come back and the clicker is told", async () => {
		const { bridge, state, question } = await askedBridge("CQ6");
		state.respondError = new Error("fetch failed");
		await bridge.handleInteraction(click(question as FakePost, "Staging"));
		await until(() => slack.called("chat.postEphemeral").some((body) => body.channel === "CQ6"));
		expect(slack.called("chat.postEphemeral").find((body) => body.channel === "CQ6")?.text).toBe(
			"I could not send your answer to T3. Try again, or answer in T3.",
		);
		expect(textOf(lastUpdate("CQ6")?.blocks)).toContain('"type":"actions"');
		// The retry works.
		state.respondError = undefined;
		await bridge.handleInteraction(click(question as FakePost, "Staging"));
		await until(() => state.responses.length > 0);
		expect(state.responses).toHaveLength(1);
		await settle(bridge);
	});

	test("a request with two questions is answered once both have a pick", async () => {
		const second: PendingQuestion = { id: "q2", header: "Notify", question: "Tell the team?", options: [{ label: "Yes" }, { label: "No" }] };
		const { bridge, state, question } = await askedBridge("CQ7", [envQuestion, second]);
		await bridge.handleInteraction(click(question as FakePost, "Staging"));
		await until(() => textOf(lastUpdate("CQ7")?.blocks).includes("chose *Staging*"));
		expect(state.responses).toEqual([]);
		expect(textOf(lastUpdate("CQ7")?.blocks)).toContain('"type":"actions"');
		await bridge.handleInteraction(click(question as FakePost, "No"));
		await until(() => state.responses.length > 0);
		expect(state.responses[0]?.answers).toEqual({ "Which environment?": "Staging", q2: "No" });
		await settle(bridge);
	});

	test("multi-select and free-text questions are posted as text with a T3 link", async () => {
		const multi: PendingQuestion = {
			id: "areas",
			header: "Areas",
			question: "Which areas?",
			multiSelect: true,
			options: [{ label: "API", description: "The REST API" }, { label: "Web" }],
		};
		const { question } = await askedBridge("CQ8", [multi]);
		expect(question?.blocks).toBeUndefined();
		expect(question?.text).toBe(
			[
				"*T3 asks: Areas*\nWhich areas?\nOptions (choose one or more):\n• *API*: The REST API\n• *Web*",
				"_Answer <https://t3.example/threads/env/thr%3A1|in T3>, or reply in this thread and I will pass your reply to T3._",
			].join("\n\n"),
		);
	});

	test("in a thread in mentions mode, a text question asks for a mention", async () => {
		const multi: PendingQuestion = { id: "areas", question: "Which areas?", multiSelect: true, options: [{ label: "API" }] };
		const { question } = await askedBridge("CQ9", [multi], { threadMode: "mentions" });
		expect(question?.text.split("\n\n").at(-1)).toBe(
			"_Answer <https://t3.example/threads/env/thr%3A1|in T3>, or mention me in this thread with your answer._",
		);
	});

	test("after a click, an answer is posted even when T3 is slow to leave waiting", async () => {
		const { bridge, state, tasks, question } = await askedBridge("CQ10");
		const fake = tasks as unknown as Record<string, unknown>;
		// T3 takes the answer but keeps listing the request, and the run `waiting`, for a few checks.
		fake.respondPendingRequest = async (taskId: string, requestId: string, answers: Record<string, unknown>) => {
			state.responses.push({ taskId, requestId, answers });
		};
		let checks = 0;
		fake.pendingRequests = async (taskId: string) => {
			if (state.responses.length > 0 && ++checks >= 3) {
				state.pending.get(taskId)?.delete("req-1");
				state.results.set("run-1", { status: "completed", reply: "Deployed to staging.", itemId: "item-done" });
			}
			return [...(state.pending.get(taskId)?.keys() ?? [])];
		};
		await bridge.handleInteraction(click(question as FakePost, "Staging"));
		await until(() => slack.postsIn("CQ10").some((post) => post.text.includes("Deployed to staging.")));
		await settle(bridge);
		expect(slack.postsIn("CQ10").filter((post) => post.text.includes("Deployed to staging."))).toHaveLength(1);
		expect(slack.postsIn("CQ10").filter((post) => post.text.startsWith("*waiting*"))).toHaveLength(1);
	});

	test("after a click, an answer from a new run is posted", async () => {
		const { bridge, state, tasks, question } = await askedBridge("CQ11");
		const fake = tasks as unknown as Record<string, unknown>;
		// T3 goes on in a new run; the run that asked stays `waiting` with the already-posted message.
		fake.respondPendingRequest = async (taskId: string, requestId: string, answers: Record<string, unknown>) => {
			state.responses.push({ taskId, requestId, answers });
			state.pending.get(taskId)?.delete(requestId);
			state.latestRun.set(taskId, "run-9");
			state.results.set("run-9", { status: "completed", reply: "Continued in a new run.", itemId: "item-new" });
		};
		await bridge.handleInteraction(click(question as FakePost, "Production"));
		await until(() => slack.postsIn("CQ11").some((post) => post.text.includes("Continued in a new run.")));
		await settle(bridge);
		expect(slack.postsIn("CQ11").at(-1)?.text).toBe("*completed* · https://t3.example/threads/env/thr%3A1\nContinued in a new run.");
	});

	test("a run that settles waiting with nothing new is not an answer: no post, no ✅, and the wait goes on", async () => {
		const { bridge, state, tasks } = await askedBridge("CQ12");
		const fake = tasks as unknown as Record<string, unknown>;
		const original = fake.waitForResult as (taskId: string, options: { runId?: string }) => Promise<WaitResult>;
		let calls = 0;
		// The follow-up's run first reports `waiting` with the message already posted, then the real answer.
		fake.waitForResult = async (taskId: string, options: { runId?: string } = {}) => {
			if (options.runId !== "run-2") return original(taskId, options);
			calls++;
			return calls === 1
				? { status: "waiting", reply: "I need one answer first.", itemId: "item-ask", runId: "run-2", timedOut: false }
				: { status: "completed", reply: "Done after the note.", itemId: "item-note", runId: "run-2", timedOut: false };
		};
		await deliver(bridge, { type: "message", user: "U1", text: "a note", channel: "CQ12", ts: "1.1", thread_ts: "1.0" });
		await settle(bridge);
		expect(calls).toBe(2);
		const texts = slack.postsIn("CQ12").map((post) => post.text);
		expect(texts.filter((text) => text.startsWith("*waiting*"))).toHaveLength(1);
		expect(texts.at(-1)).toBe("*completed*\nDone after the note.");
		expect(slack.called("reactions.add").filter((body) => body.channel === "CQ12" && body.timestamp === "1.1").map((body) => body.name)).toEqual([
			"eyes",
			"white_check_mark",
		]);
		expect(state.calls.filter((call) => call === "pending:list:thr:1").length).toBeGreaterThan(1);
	});

	test("at boot a question left posting is freed and one left answering is reopened with its buttons", async () => {
		const store = new Store(":memory:");
		const stuckPosting = store.claimQuestion({ t3ThreadId: "thr:7", requestId: "req-a", channel: "CQ13", threadTs: "1.0", runId: "run-1" });
		const answering = store.claimQuestion({ t3ThreadId: "thr:7", requestId: "req-b", channel: "CQ13", threadTs: "1.0", runId: "run-1" }) as number;
		store.setQuestionPosted(answering, "500.9999", [envQuestion], "open");
		store.setQuestionSelections(answering, { 0: { option: 0, user: "U1" } });
		expect(store.moveQuestion(answering, "open", "answering")).toBe(true);
		const { bridge } = makeBridge(slack, {}, store);
		bridge.resumeWaits();
		expect(stuckPosting).toBeDefined();
		expect(store.hasQuestion("thr:7", "req-a")).toBe(false);
		expect(store.question(answering)).toMatchObject({ state: "open", selections: {} });
		await until(() => slack.called("chat.update").some((body) => body.channel === "CQ13"));
		const update = slack.called("chat.update").find((body) => body.channel === "CQ13") as { ts: string; blocks: unknown[] };
		expect(update.ts).toBe("500.9999");
		expect(textOf(update.blocks)).toContain('"type":"actions"');
	});

	test("an unsigned interaction is refused", async () => {
		const { bridge } = makeBridge(slack);
		const response = await bridge.handleInteraction(interactionRequest({ type: "block_actions" }, "wrong"));
		expect(response.status).toBe(401);
	});
});

describe("question rendering", () => {
	test("buttonable needs single-choice questions with options", () => {
		expect(buttonable([envQuestion])).toBe(true);
		expect(buttonable([{ ...envQuestion, multiSelect: true }])).toBe(false);
		expect(buttonable([{ ...envQuestion, options: [] }])).toBe(false);
		expect(buttonable([])).toBe(false);
	});

	test("answersFor waits for every question and uses value, else label", () => {
		expect(answersFor([envQuestion], {})).toBeUndefined();
		expect(answersFor([envQuestion], { 0: { option: 1, user: "U1" } })).toEqual({ "Which environment?": "prod" });
		expect(answersFor([envQuestion], { 0: { option: 0, user: "U1" } })).toEqual({ "Which environment?": "Staging" });
	});

	test("buttons carry a small value without T3 ids, and long labels are cut to Slack's limits", () => {
		const long: PendingQuestion = { id: "x:y:z", question: "Q?", options: [{ label: "L".repeat(100) }] };
		const view = questionBlocks({ id: 7, questions: [long], selections: {}, state: "open" });
		const button = (view.blocks.find((block) => (block as { type: string }).type === "actions") as { elements: Button[] }).elements[0] as Button;
		expect(button.text.text).toHaveLength(75);
		expect(parseButtonValue(button.value)).toEqual({ r: 7, q: 0, o: 0 });
		expect(button.value).not.toContain("x:y:z");
		expect(parseButtonValue("nonsense")).toBeUndefined();
		expect(parseButtonValue('{"r":-1,"q":0,"o":0}')).toBeUndefined();
	});

	test("a question's notification text cannot ping a channel", () => {
		const view = questionBlocks({ id: 1, questions: [{ id: "a", question: "Tell <!here> and <!subteam^S1>?", options: [{ label: "Yes" }] }], selections: {}, state: "open" });
		expect(view.text).toBe("T3 asks: Tell @here and @group?");
	});

	test("question text escapes Slack markup from T3", () => {
		const text = questionText([{ id: "a", question: "Use <!here> & <@U1>?", options: [] }], undefined, "thr:9");
		expect(text).toContain("Use &lt;!here&gt; &amp; &lt;@U1&gt;?");
		expect(text).toContain("in T3 (thread `thr:9`)");
	});
});
