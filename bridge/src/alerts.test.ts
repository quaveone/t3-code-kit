import { describe, expect, test } from "bun:test";
import { alertFingerprint, alertSample, normaliseAlert } from "./alerts.ts";

describe("normaliseAlert", () => {
	test("replaces numbers, ids, timestamps, links and quoted values with placeholders", () => {
		expect(
			normaliseAlert(
				'Job  SYNC failed at 2026-11-30T14:02:11Z on pod web-5d8f7c9b6-x2k4p: "connection reset" (run 8f3a2c1d9e, req 3fa85f64-5717-4562-b3fc-2c963f66afa6) after 30012 ms <https://ci.example.com/runs/991|logs> <@U123>',
			),
		).toBe("job sync failed at <ts> on pod web-<hex>-<id>: <q> (run <hex>, req <uuid>) after <n> ms <url>");
	});
	test("keeps words, short codes and punctuation", () => {
		expect(normaliseAlert("HTTP 502 from api-gateway: upstream ECONNREFUSED; s3 upload failed")).toBe(
			"http <n> from api-gateway: upstream econnrefused; s<n> upload failed",
		);
	});
	test("times, 0x values and single-quoted values", () => {
		expect(normaliseAlert("At 09:15:02.123 UTC pointer 0xdeadbeef was 'null'")).toBe("at <ts> pointer <hex> was <q>");
		// An apostrophe inside a word is not a quote.
		expect(normaliseAlert("can't connect")).toBe("can't connect");
	});
});

describe("alertFingerprint", () => {
	test("alerts that differ only in ids, numbers, timestamps or quoted values collide", () => {
		const pairs: [string, string][] = [
			[
				"Job sync-users failed at 2026-11-30T14:02:11Z: timeout after 30012 ms (run 8f3a2c1d9e)",
				"Job sync-users failed at 2026-12-01T03:15:00Z: timeout after 29950 ms (run 1b2c3d4e5f)",
			],
			['Error: Cannot find module "lodash" in /app/build/7731', 'error: cannot find module "express" in /app/build/7802'],
			[
				"Pod web-5d8f7c9b6-x2k4p restarted 3 times (request 3fa85f64-5717-4562-b3fc-2c963f66afa6)",
				"Pod web-6c9d8f7b5-q7r2t restarted 12 times (request 9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d)",
			],
			[
				"Deploy <https://ci.example.com/runs/1|#1> failed at 14:02",
				"Deploy  <https://ci.example.com/runs/2|#2>  failed at 15:47",
			],
		];
		for (const [a, b] of pairs) expect(alertFingerprint(a)).toBe(alertFingerprint(b));
	});
	test("clearly different errors do not collide", () => {
		const distinct = [
			"Database connection refused on db-primary",
			"Out of memory in worker",
			"Job sync-users failed: timeout",
			"Job sync-orders failed: timeout",
			"Disk usage above 90% on node-1",
			"HTTP 502 from api-gateway",
		];
		expect(new Set(distinct.map(alertFingerprint)).size).toBe(distinct.length);
	});
	test("is a SHA-256 hex digest", () => {
		expect(alertFingerprint("x")).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("alertSample", () => {
	test("puts the text on one line and cuts it to 300 characters", () => {
		expect(alertSample("a\n\n b")).toBe("a b");
		const sample = alertSample("x".repeat(400));
		expect(sample).toHaveLength(300);
		expect(sample.endsWith("…")).toBe(true);
	});
});
