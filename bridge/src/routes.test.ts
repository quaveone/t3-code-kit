import { describe, expect, test } from "bun:test";
import { InvalidGrantError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { Config } from "./config.ts";
import { createRouter, type RouterDeps } from "./routes.ts";

// GET /oauth/callback: a sign-in the visitor cannot finish (expired, reused or denied) is a 400, not a 500, so it
// does not trip the bridge's 5xx alert. Anything else the bridge fails on is still a 500.

function router(finishLogin: (code: string) => Promise<void>) {
	const t3 = { finishLogin, startLogin: async () => "", connect: async () => ({}) } as unknown as RouterDeps["t3"];
	return createRouter({ config: {} as Config, store: {} as RouterDeps["store"], t3, tasks: {} as RouterDeps["tasks"], slack: undefined });
}

const callback = (query: string) => new Request(`http://bridge/oauth/callback?${query}`);

describe("GET /oauth/callback", () => {
	test("signs in with a good code", async () => {
		const codes: string[] = [];
		const response = await router(async (code) => void codes.push(code))(callback("code=good"));
		expect(response.status).toBe(200);
		expect(codes).toEqual(["good"]);
	});

	test("an expired or reused code is a 400 that says how to start again", async () => {
		const response = await router(async () => {
			throw new InvalidGrantError("The authorization code is invalid or expired.");
		})(callback("code=old"));
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("POST /v1/t3/login");
	});

	test("a denied sign-in is a 400 and does not try the code", async () => {
		let tried = false;
		const response = await router(async () => {
			tried = true;
		})(callback("error=access_denied"));
		expect(response.status).toBe(400);
		expect(tried).toBe(false);
	});

	test("a missing code is a 400", async () => {
		expect((await router(async () => {})(callback(""))).status).toBe(400);
	});

	test("any other failure is still a 500", async () => {
		const response = await router(async () => {
			throw new Error("store is read-only");
		})(callback("code=good"));
		expect(response.status).toBe(500);
	});
});
