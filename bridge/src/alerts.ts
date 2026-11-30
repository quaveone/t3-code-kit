/**
 * Alert fingerprints: pure functions, no I/O. Two alerts that differ only in ids, numbers, timestamps, links or
 * quoted values are the same problem, so they get the same fingerprint and the second one starts no new T3 thread.
 */

import { createHash } from "node:crypto";

/** Longest alert text that is normalised; the rest of a huge alert adds nothing to telling problems apart. */
const MAX_NORMALISED_INPUT = 20_000;

/**
 * Normalises alert text so repeats of one problem compare equal. In order:
 *
 * 1. lower-case;
 * 2. Slack mentions and channel links (`<@U123>`, `<#C123|name>`, `<!here>`) are dropped;
 * 3. links (`<https://…|label>`, bare `https://…`) become `<url>`;
 * 4. quoted values (`"…"`, `'…'`, `` `…` ``, `“…”`, within one line) become `<q>`;
 * 5. UUIDs become `<uuid>`;
 * 6. dates and times (ISO 8601, `2026-11-30 14:02:11`, `14:02:11.123`, with zone) become `<ts>`;
 * 7. hex ids (`0x…`, or 7+ hex characters with a digit, like a commit SHA) become `<hex>`;
 * 8. other ids that mix letters and digits (5+ characters, 2+ digits, like a pod suffix `x2k4p`) become `<id>`;
 * 9. every remaining run of digits becomes `<n>`;
 * 10. whitespace collapses to single spaces, trimmed.
 */
export function normaliseAlert(text: string): string {
	return text
		.slice(0, MAX_NORMALISED_INPUT)
		.toLowerCase()
		.replace(/<[@#!][^<>\s]*>/g, " ")
		.replace(/<(?:https?|mailto):[^<>|\s]*(?:\|[^<>]*)?>/g, "<url>")
		.replace(/\b(?:https?|ftp):\/\/[^\s<>"'`)]+/g, "<url>")
		.replace(/"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|`[^`\n]*`|(?<![a-z0-9])'[^'\n]*'(?![a-z0-9])/g, "<q>")
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<uuid>")
		.replace(
			/\b\d{4}-\d{2}-\d{2}(?:[t ]\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?)?(?:z|[+-]\d{2}:?\d{2}\b)?|\b\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:\s?(?:am|pm|utc|z))?\b/g,
			"<ts>",
		)
		.replace(/\b0x[0-9a-f]+\b/g, "<hex>")
		.replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/g, "<hex>")
		.replace(/\b[a-z0-9]{5,}\b/g, (word) => (/[a-z]/.test(word) && (word.match(/\d/g)?.length ?? 0) >= 2 ? "<id>" : word))
		.replace(/\d+/g, "<n>")
		.replace(/\s+/g, " ")
		.trim();
}

/** SHA-256 (hex) of the normalised alert text. */
export function alertFingerprint(text: string): string {
	return createHash("sha256").update(normaliseAlert(text)).digest("hex");
}

/** The ledger's sample of an alert: its text on one line, cut to 300 characters. */
export function alertSample(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length <= 300 ? line : `${line.slice(0, 299)}…`;
}
