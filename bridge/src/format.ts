/**
 * Markdown to Slack formatting. T3 answers are GitHub-flavoured Markdown; Slack's `mrkdwn` is a different,
 * smaller dialect, so posting the answer raw shows literal `**bold**` and `[text](url)`. These are pure
 * functions with no I/O so the posting path can format and split an answer before sending it.
 */

const DEFAULT_MAX_CHARS = 3500;
const DEFAULT_MAX_PARTS = 4;
/** Smallest part size we accept, so a closing fence and a little text always fit. */
const MIN_MAX_CHARS = 32;

/** Any indentation: agents put fenced blocks inside list items, indented four spaces or more. */
const FENCE_OPEN = /^(\s*)(`{3,}|~{3,})(.*)$/;
const HORIZONTAL_RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const BULLET = /^(\s*)[-*+][ \t]+(.*)$/;
const ORDERED = /^(\s*)(\d{1,9})[.)][ \t]+(.*)$/;
const QUOTE = /^\s{0,3}>+[ \t]?(.*)$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
/** Slack tokens already in the input: user/channel mentions, special mentions, links. Kept verbatim. */
const SLACK_TOKEN = /<(?:[@#!][A-Za-z0-9][^<>\s|]*(?:\|[^<>]*)?|(?:https?|mailto):[^<>\s|]+(?:\|[^<>]*)?)>/g;
const BARE_URL = /\bhttps?:\/\/[^\s<>]+/g;
const ABSOLUTE_URL = /^(?:https?|mailto|ftp):/i;

/** Escapes the three characters Slack treats as control characters in message text. */
function escapeSlack(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Turns the Slack tokens that notify many people into plain text: `<!channel>`, `<!here>` and `<!everyone>` become
 * `@channel`, `@here` and `@everyone`, and a user group `<!subteam^S…|@team>` becomes its label (or `@group`). An
 * answer or report from T3 must not page a whole channel. User mentions, channel links and URLs are left alone.
 */
export function defuseBroadcasts(text: string): string {
	return text
		.replace(/<!(channel|here|everyone)(?:\|[^<>]*)?>/gi, (_, name: string) => `@${name.toLowerCase()}`)
		.replace(/<!subteam\^[^<>|\s]*(?:\|([^<>]*))?>/gi, (_, label: string | undefined) => label?.trim() || "@group");
}

/** A Slack token as the plain text it shows, for places a token cannot go (link labels). */
function tokenText(token: string): string {
	const inner = token.slice(1, -1);
	const bar = inner.indexOf("|");
	const target = bar === -1 ? inner : inner.slice(0, bar);
	const label = bar === -1 ? "" : inner.slice(bar + 1).trim();
	if (target.startsWith("@")) return label ? (label.startsWith("@") ? label : `@${label}`) : target;
	if (target.startsWith("#")) return label ? (label.startsWith("#") ? label : `#${label}`) : target;
	if (target.startsWith("!")) {
		if (label) return label;
		return target.startsWith("!subteam^") ? "@group" : `@${target.slice(1)}`;
	}
	return label || target;
}

/**
 * Makes a link label plain: Slack tokens become their text and `<`, `>` and `|` never remain, since a label cannot
 * hold another token and `|` or `>` would end it early. `text` is already escaped apart from held tokens.
 */
function plainLabel(text: string): string {
	return text
		.replace(SLACK_TOKEN, (token) => tokenText(token).replace(/</g, "&lt;").replace(/>/g, "&gt;"))
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/\|/g, "/");
}

/**
 * Code block content: Slack ends a code block at any run of three backticks, wherever it is, so such runs inside the
 * code get a zero-width space between their backticks. The text shows the same and the block stays one block.
 */
function defuseFences(code: string): string {
	return code.replace(/`{3,}/g, (run) => run.split("").join("​"));
}

/** Placeholder store: converted fragments are swapped out so later passes cannot touch them. */
class Slots {
	private values: string[] = [];
	hold(value: string): string {
		this.values.push(value);
		return `\u0000${this.values.length - 1}\u0000`;
	}
	restore(text: string): string {
		let out = text;
		// Fragments may contain other placeholders (a link label held inside a link), so loop.
		for (let i = 0; i < 8 && out.includes("\u0000"); i++) {
			out = out.replace(/\u0000(\d+)\u0000/g, (_, n: string) => this.values[Number(n)] ?? "");
		}
		return out;
	}
}

/** Drops Markdown emphasis markers, for places Slack cannot format (link labels, table cells, headings). */
function stripEmphasis(text: string): string {
	return text
		.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
		.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
		.replace(/(^|[^\w*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\w*])/g, "$1$2");
}

type ParsedLink = { label: string; url: string; end: number };

/**
 * Reads `[label](url "title")` starting at `start` (the `[`). Brackets in the label and parentheses in the
 * URL are balanced, so `[x](https://en.wikipedia.org/wiki/Foo_(bar))` keeps the whole URL.
 */
function parseLink(text: string, start: number): ParsedLink | undefined {
	let depth = 0;
	let i = start;
	for (; i < text.length; i++) {
		const ch = text[i];
		if (ch === "\\") {
			i++;
			continue;
		}
		if (ch === "[") depth++;
		else if (ch === "]" && --depth === 0) break;
	}
	if (depth !== 0 || text[i + 1] !== "(") return undefined;
	const label = text.slice(start + 1, i);
	let parens = 0;
	let j = i + 1;
	for (; j < text.length; j++) {
		const ch = text[j];
		if (ch === "(") parens++;
		else if (ch === ")" && --parens === 0) break;
		else if (ch === "\n") return undefined;
	}
	if (parens !== 0) return undefined;
	const inner = text.slice(i + 2, j).trim();
	const angle = inner.match(/^<([^>]*)>/);
	const url = angle ? (angle[1] ?? "") : (inner.split(/\s+/)[0] ?? "");
	return { label, url, end: j + 1 };
}

/** Slack link `<url|label>`; `|` and `>` cannot appear raw in the URL part. The label is already escaped. */
function slackLink(url: string, escapedLabel: string): string {
	const safeUrl = url.replace(/&/g, "&amp;").replace(/</g, "%3C").replace(/>/g, "%3E").replace(/\|/g, "%7C");
	const safeLabel = escapedLabel.replace(/\|/g, "/").trim();
	return safeLabel ? `<${safeUrl}|${safeLabel}>` : `<${safeUrl}>`;
}

/** Trims sentence punctuation that follows a bare URL, keeping balanced closing parentheses. */
function trimUrl(url: string): { url: string; rest: string } {
	let end = url.length;
	while (end > 0) {
		const ch = url[end - 1] ?? "";
		if (/[.,;:!?'"*_~]/.test(ch)) {
			end--;
			continue;
		}
		if (ch === ")") {
			const body = url.slice(0, end);
			const open = (body.match(/\(/g) ?? []).length;
			const close = (body.match(/\)/g) ?? []).length;
			if (close > open) {
				end--;
				continue;
			}
		}
		break;
	}
	return { url: url.slice(0, end), rest: url.slice(end) };
}

/** Converts inline Markdown in one line of ordinary text. */
function convertInline(text: string, slots: Slots): string {
	let out = text;

	// Code spans first: nothing inside them is converted, only Slack's control characters are escaped.
	out = out.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, _ticks: string, code: string) => {
		const trimmed = /^ [\s\S]* $/.test(code) && code.trim() ? code.slice(1, -1) : code;
		return slots.hold(`\`${escapeSlack(trimmed)}\``);
	});

	// Backslash escapes produce the literal character.
	out = out.replace(/\\([!-/:-@[-`{-~])/g, (_, ch: string) => slots.hold(escapeSlack(ch)));

	// Slack tokens already present stay exactly as written.
	out = out.replace(SLACK_TOKEN, (token) => slots.hold(token));

	// Images and links.
	let linked = "";
	for (let i = 0; i < out.length; i++) {
		const ch = out[i];
		const isImage = ch === "!" && out[i + 1] === "[";
		if (ch === "[" || isImage) {
			const link = parseLink(out, isImage ? i + 1 : i);
			if (link) {
				// Held fragments in the label are already escaped; escape only the raw text around them.
				const label = plainLabel(slots.restore(escapeSlack(stripEmphasis(link.label))));
				const url = slots.restore(link.url).replace(/^<(.*)>$/, "$1");
				const shown = label.trim() ? label : escapeSlack(url);
				linked += slots.hold(ABSOLUTE_URL.test(url) ? slackLink(url, shown) : shown);
				i = link.end - 1;
				continue;
			}
		}
		linked += ch;
	}
	out = linked;

	// Bare URLs: Slack links them itself; hold them so emphasis cannot eat `_` or `*` inside.
	out = out.replace(BARE_URL, (match) => {
		const { url, rest } = trimUrl(match);
		return slots.hold(escapeSlack(url)) + rest;
	});

	out = escapeSlack(out);

	// Emphasis. Bold goes through a sentinel so the italic pass does not see its `*`.
	const BOLD = "\u0001";
	out = out
		.replace(/\*\*\*(?=\S)([\s\S]*?\S)\*\*\*/g, `${BOLD}_$1_${BOLD}`)
		.replace(/(^|[^\w])___(?=\S)([\s\S]*?\S)___(?!\w)/g, `$1${BOLD}_$2_${BOLD}`)
		.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, `${BOLD}$1${BOLD}`)
		.replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, `$1${BOLD}$2${BOLD}`)
		.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "~$1~")
		.replace(/(^|[^\w*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\w*])/g, "$1_$2_")
		.replace(/\u0001/g, "*");
	return out;
}

function splitTableRow(line: string): string[] {
	let row = line.trim();
	if (row.startsWith("|")) row = row.slice(1);
	if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
	const cells: string[] = [];
	let cell = "";
	let inCode = false;
	for (let i = 0; i < row.length; i++) {
		const ch = row[i] ?? "";
		if (ch === "\\" && row[i + 1] === "|") {
			cell += "|";
			i++;
		} else if (ch === "`") {
			inCode = !inCode;
			cell += ch;
		} else if (ch === "|" && !inCode) {
			cells.push(cell);
			cell = "";
		} else cell += ch;
	}
	cells.push(cell);
	return cells.map((c) => c.trim());
}

/** Plain, unescaped text for a table cell (widths are measured on what people see): inside a code block Slack shows markers literally, so drop them. */
function plainCell(cell: string): string {
	let out = "";
	for (let i = 0; i < cell.length; i++) {
		const ch = cell[i];
		const isImage = ch === "!" && cell[i + 1] === "[";
		if (ch === "[" || isImage) {
			const link = parseLink(cell, isImage ? i + 1 : i);
			if (link) {
				const label = link.label || link.url;
				out += ABSOLUTE_URL.test(link.url) && label !== link.url ? `${label} (${link.url})` : label;
				i = link.end - 1;
				continue;
			}
		}
		out += ch;
	}
	return stripEmphasis(out).replace(/`/g, "").replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

const width = (text: string) => [...text].length;

/** Renders a Markdown table as an aligned monospace block, since Slack has no tables. */
function renderTable(header: string, separator: string, body: string[]): string {
	const aligns = splitTableRow(separator).map((spec) =>
		spec.endsWith(":") && !spec.startsWith(":") ? "right" : "left",
	);
	const rows = [header, ...body].map((line) => splitTableRow(line).map(plainCell));
	const columns = Math.max(...rows.map((r) => r.length));
	const widths: number[] = [];
	for (let c = 0; c < columns; c++) widths.push(Math.max(1, ...rows.map((r) => width(r[c] ?? ""))));
	const pad = (text: string, c: number) => {
		const gap = " ".repeat((widths[c] ?? 0) - width(text));
		return aligns[c] === "right" ? gap + escapeSlack(text) : escapeSlack(text) + gap;
	};
	const render = (row: string[]) =>
		widths
			.map((_, c) => pad(row[c] ?? "", c))
			.join("  ")
			.trimEnd();
	const lines = rows.map(render);
	lines.splice(1, 0, widths.map((w) => "-".repeat(w)).join("  "));
	return ["```", ...lines, "```"].join("\n");
}

/** Converts one line that is not code or a table. */
function convertLine(line: string, slots: Slots): string {
	if (HORIZONTAL_RULE.test(line)) return "";
	const heading = line.match(HEADING);
	if (heading) {
		const text = convertInline(stripEmphasis(heading[2] ?? ""), slots).trim();
		return text ? `*${slots.restore(text)}*` : "";
	}
	const quote = line.match(QUOTE);
	if (quote) return `> ${convertLine(quote[1] ?? "", slots)}`.trimEnd();
	const bullet = line.match(BULLET);
	if (bullet) {
		let rest = bullet[2] ?? "";
		let box = "";
		const task = rest.match(/^\[([ xX])\][ \t]+(.*)$/);
		if (task) {
			box = task[1] === " " ? "☐ " : "☑ ";
			rest = task[2] ?? "";
		}
		return `${bullet[1] ?? ""}• ${box}${convertInline(rest, slots)}`;
	}
	const ordered = line.match(ORDERED);
	if (ordered) return `${ordered[1] ?? ""}${ordered[2]}. ${convertInline(ordered[3] ?? "", slots)}`;
	return convertInline(line, slots);
}

/**
 * Converts GitHub-flavoured Markdown to Slack `mrkdwn`. Code (inline and fenced) is not converted; only
 * `&`, `<`, `>` are escaped there, because Slack parses those characters everywhere in a message.
 */
export function toSlackMrkdwn(markdown: string): string {
	const slots = new Slots();
	const lines = markdown.replace(/\r\n?/g, "\n").replace(/[\u0000\u0001]/g, "").split("\n");
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		const fence = line.match(FENCE_OPEN);
		if (fence && !(fence[2]?.startsWith("`") && fence[3]?.includes("`"))) {
			// Only a fence of the same character, at least as long, closes the block; any other fence-looking line is
			// code. The opening fence's indentation is removed from the code lines, as Markdown does.
			const indent = (fence[1] ?? "").length;
			const marker = fence[2] ?? "```";
			const closing = new RegExp(`^[ \\t]{0,${indent + 3}}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
			out.push("```");
			i++;
			for (; i < lines.length; i++) {
				const code = lines[i] ?? "";
				if (closing.test(code)) break;
				const leading = code.match(/^[ \t]*/)?.[0].length ?? 0;
				out.push(defuseFences(escapeSlack(code.slice(Math.min(indent, leading)))));
			}
			out.push("```");
			continue;
		}
		const next = lines[i + 1];
		if (line.includes("|") && next !== undefined && next.includes("|") && TABLE_SEPARATOR.test(next)) {
			const body: string[] = [];
			let j = i + 2;
			for (; j < lines.length; j++) {
				const row = lines[j] ?? "";
				if (!row.trim() || !row.includes("|")) break;
				body.push(row);
			}
			out.push(renderTable(line, next, body));
			i = j - 1;
			continue;
		}
		out.push(slots.restore(convertLine(line, slots)).trimEnd());
	}
	return out
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** True when `text` leaves a ``` fence open (counting fence lines from the start). */
function endsInsideFence(text: string): boolean {
	let open = false;
	for (const line of text.split("\n")) if (/^\s*```/.test(line)) open = !open;
	return open;
}

/** Moves a hard cut back so it does not land inside a `<…>` token, an `&…;` entity or a surrogate pair. */
function safeHardCut(text: string, cut: number): number {
	let at = cut;
	const lt = text.lastIndexOf("<", at - 1);
	if (lt > 0 && text.lastIndexOf(">", at - 1) < lt && text.indexOf(">", at) !== -1) at = lt;
	const amp = text.lastIndexOf("&", at - 1);
	const entity = amp >= 0 ? text.slice(amp).match(/^&(?:amp|lt|gt);/) : null;
	if (entity && amp > 0 && amp + entity[0].length > at) at = amp;
	const code = text.charCodeAt(at - 1);
	if (code >= 0xd800 && code <= 0xdbff) at--;
	return at > 0 ? at : cut;
}

/** Picks where to end a part: a paragraph break, then a line break, then a space, then a hard cut. */
function findCut(text: string, limit: number): number {
	const window = text.slice(0, limit + 1);
	const half = Math.floor(limit / 2);
	const paragraph = window.lastIndexOf("\n\n", limit);
	if (paragraph >= half) return paragraph;
	const line = window.lastIndexOf("\n", limit);
	if (line >= half) return line;
	const space = window.lastIndexOf(" ", limit);
	if (space >= half) return space;
	return safeHardCut(text, limit);
}

/**
 * Splits already-converted Slack text into messages of at most `maxChars` characters, at most `maxParts`
 * messages. A part never ends inside a code block: the fence is closed at the end of the part and reopened
 * at the start of the next. When the text does not fit, `truncated` is true and the caller appends its own
 * "full answer in T3" line (leave room for it by passing a smaller `maxChars`). Empty text gives no parts.
 */
export function splitForSlack(
	text: string,
	options?: { maxChars?: number; maxParts?: number },
): { parts: string[]; truncated: boolean } {
	const maxChars = Math.max(MIN_MAX_CHARS, Math.floor(options?.maxChars ?? DEFAULT_MAX_CHARS));
	const maxParts = Math.max(1, Math.floor(options?.maxParts ?? DEFAULT_MAX_PARTS));
	const parts: string[] = [];
	let rest = text.trim();
	while (rest) {
		if (rest.length <= maxChars) {
			parts.push(rest);
			return { parts, truncated: false };
		}
		let cut = findCut(rest, maxChars);
		let head = rest.slice(0, cut).trimEnd();
		let inFence = endsInsideFence(head);
		if (inFence) {
			// Leave room for the closing fence.
			cut = findCut(rest, maxChars - 4);
			head = rest.slice(0, cut).trimEnd();
			inFence = endsInsideFence(head);
		}
		// Do not end a part on an opening fence line: move that line to the next part.
		const lastLineStart = head.lastIndexOf("\n") + 1;
		if (inFence && lastLineStart > 0 && /^\s*```/.test(head.slice(lastLineStart))) {
			cut = lastLineStart;
			head = rest.slice(0, cut).trimEnd();
			inFence = false;
		}
		let tail = rest.slice(cut).replace(/^\n+/, "");
		if (!inFence) tail = tail.trimStart();
		if (inFence) {
			head = `${head}\n\`\`\``;
			const closing = tail.match(/^\s*```[ \t]*(?:\n|$)/);
			// The cut fell just before the closing fence: it is now in this part, so do not reopen.
			tail = closing ? tail.slice(closing[0].length).trimStart() : `\`\`\`\n${tail}`;
		}
		if (parts.length === maxParts - 1) {
			parts.push(head);
			return { parts, truncated: true };
		}
		parts.push(head);
		rest = tail;
	}
	return { parts, truncated: false };
}
