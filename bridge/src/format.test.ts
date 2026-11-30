import { describe, expect, test } from "bun:test";
import { splitForSlack, toSlackMrkdwn } from "./format.ts";

describe("toSlackMrkdwn: emphasis", () => {
	test("bold, italic and strike", () => {
		expect(toSlackMrkdwn("**Hotfix:** ship it")).toBe("*Hotfix:* ship it");
		expect(toSlackMrkdwn("__bold__ text")).toBe("*bold* text");
		expect(toSlackMrkdwn("an *italic* word")).toBe("an _italic_ word");
		expect(toSlackMrkdwn("an _italic_ word")).toBe("an _italic_ word");
		expect(toSlackMrkdwn("~~gone~~ now")).toBe("~gone~ now");
	});
	test("nested emphasis", () => {
		expect(toSlackMrkdwn("**bold with *italic* inside**")).toBe("*bold with _italic_ inside*");
		expect(toSlackMrkdwn("*italic with **bold** inside*")).toBe("_italic with *bold* inside_");
		expect(toSlackMrkdwn("***both***")).toBe("*_both_*");
		expect(toSlackMrkdwn("**a** and **b**")).toBe("*a* and *b*");
	});
	test("leaves identifiers and arithmetic alone", () => {
		expect(toSlackMrkdwn("snake_case_name and foo__bar__baz")).toBe("snake_case_name and foo__bar__baz");
		expect(toSlackMrkdwn("2 * 3 * 4")).toBe("2 * 3 * 4");
	});
	test("backslash escapes give the literal character", () => {
		expect(toSlackMrkdwn("\\*not italic\\*")).toBe("*not italic*");
	});
});

describe("toSlackMrkdwn: links", () => {
	test("inline links and images", () => {
		expect(toSlackMrkdwn("see [the docs](https://example.com/docs)")).toBe("see <https://example.com/docs|the docs>");
		expect(toSlackMrkdwn("![logo](https://example.com/a.png)")).toBe("<https://example.com/a.png|logo>");
		expect(toSlackMrkdwn("![](https://example.com/a.png)")).toBe(
			"<https://example.com/a.png|https://example.com/a.png>",
		);
	});
	test("links with parentheses and titles", () => {
		expect(toSlackMrkdwn("[Foo](https://en.wikipedia.org/wiki/Foo_(bar)) after")).toBe(
			"<https://en.wikipedia.org/wiki/Foo_(bar)|Foo> after",
		);
		expect(toSlackMrkdwn('[t](https://x.io "Title")')).toBe("<https://x.io|t>");
	});
	test("link text with emphasis, brackets and special characters", () => {
		expect(toSlackMrkdwn("[**PR #12**](https://github.com/o/r/pull/12)")).toBe(
			"<https://github.com/o/r/pull/12|PR #12>",
		);
		expect(toSlackMrkdwn("[a [b] c](https://x.io)")).toBe("<https://x.io|a [b] c>");
		expect(toSlackMrkdwn("[a < b & c](https://x.io/?q=1&r=2)")).toBe(
			"<https://x.io/?q=1&amp;r=2|a &lt; b &amp; c>",
		);
		expect(toSlackMrkdwn("[pipe|label](https://x.io)")).toBe("<https://x.io|pipe/label>");
	});
	test("relative links keep only their text", () => {
		expect(toSlackMrkdwn("read [the guide](./docs/guide.md)")).toBe("read the guide");
	});
	test("bare URLs stay, even with underscores, and trailing punctuation is outside", () => {
		expect(toSlackMrkdwn("open https://x.io/a_b_c/*x* now")).toBe("open https://x.io/a_b_c/*x* now");
		expect(toSlackMrkdwn("see https://x.io/a?b=1&c=2.")).toBe("see https://x.io/a?b=1&amp;c=2.");
		expect(toSlackMrkdwn("(https://x.io/wiki/A_(b))")).toBe("(https://x.io/wiki/A_(b))");
	});
});

describe("toSlackMrkdwn: escaping and Slack tokens", () => {
	test("escapes control characters in text", () => {
		expect(toSlackMrkdwn("a < b && c > d")).toBe("a &lt; b &amp;&amp; c &gt; d");
	});
	test("keeps Slack tokens already in the input", () => {
		const text = "hi <@U123ABC> in <#C0123|general>, <!here> <!subteam^S1|@team> <https://x.io|X> <mailto:a@b.co>";
		expect(toSlackMrkdwn(text)).toBe(text);
	});
	test("a Slack link with underscores is not turned into italics", () => {
		expect(toSlackMrkdwn("<https://x.io/a_b_c|my_link_here> **ok**")).toBe("<https://x.io/a_b_c|my_link_here> *ok*");
	});
	test("an angle bracket that is not a token is escaped", () => {
		expect(toSlackMrkdwn("<div> and <not a token>")).toBe("&lt;div&gt; and &lt;not a token&gt;");
	});
});

describe("toSlackMrkdwn: blocks", () => {
	test("headings of any level become bold lines", () => {
		expect(toSlackMrkdwn("# Title\n## Sub **x**\n###### Deep ##")).toBe("*Title*\n*Sub x*\n*Deep*");
	});
	test("bullets keep nesting, numbered lists stay", () => {
		expect(toSlackMrkdwn("- one\n  - two **b**\n    * three\n+ four")).toBe(
			"• one\n  • two *b*\n    • three\n• four",
		);
		expect(toSlackMrkdwn("1. first\n2) second *it*")).toBe("1. first\n2. second _it_");
	});
	test("task list items", () => {
		expect(toSlackMrkdwn("- [ ] todo\n- [x] done")).toBe("• ☐ todo\n• ☑ done");
	});
	test("quotes stay quotes and their content is converted", () => {
		expect(toSlackMrkdwn("> **note** a < b")).toBe("> *note* a &lt; b");
		expect(toSlackMrkdwn(">> nested\n> - item")).toBe("> nested\n> • item");
	});
	test("horizontal rules become a blank line", () => {
		expect(toSlackMrkdwn("above\n\n---\n\nbelow")).toBe("above\n\nbelow");
		expect(toSlackMrkdwn("above\n***\nbelow")).toBe("above\n\nbelow");
	});
	test("normalises CRLF and trims", () => {
		expect(toSlackMrkdwn("\r\n**a**\r\nb\r\n")).toBe("*a*\nb");
	});
});

describe("toSlackMrkdwn: code", () => {
	test("inline code is not converted", () => {
		expect(toSlackMrkdwn("run `**x** [a](b) _y_` then **go**")).toBe("run `**x** [a](b) _y_` then *go*");
		expect(toSlackMrkdwn("``a ` b``")).toBe("`a ` b`");
	});
	test("inline code escapes only control characters", () => {
		expect(toSlackMrkdwn("`a < b && <@U1>`")).toBe("`a &lt; b &amp;&amp; &lt;@U1&gt;`");
	});
	test("fenced code is passed through and the language tag dropped", () => {
		const md = "before\n```ts\nconst a = **b** * c; // [x](y)\n# not a heading\n- not a bullet\n```\nafter **x**";
		expect(toSlackMrkdwn(md)).toBe(
			"before\n```\nconst a = **b** * c; // [x](y)\n# not a heading\n- not a bullet\n```\nafter *x*",
		);
	});
	test("tilde fences, longer fences and unterminated fences", () => {
		expect(toSlackMrkdwn("~~~python\nx = 1 < 2\n~~~")).toBe("```\nx = 1 &lt; 2\n```");
		expect(toSlackMrkdwn("````md\n```\ninner\n```\n````")).toBe("```\n```\ninner\n```\n```");
		expect(toSlackMrkdwn("```\nopen forever **x**")).toBe("```\nopen forever **x**\n```");
	});
	test("keeps indentation and blank lines inside code", () => {
		expect(toSlackMrkdwn("```\nif x:\n\n\n    y()\n```")).toBe("```\nif x:\n\n    y()\n```");
	});
});

describe("toSlackMrkdwn: tables", () => {
	test("render as an aligned code block", () => {
		const md = [
			"Results:",
			"",
			"| Name | Count | Link |",
			"|------|------:|:-----|",
			"| **api** | 1 | [PR](https://x.io/1) |",
			"| `web` & co | 200 | none |",
			"",
			"after",
		].join("\n");
		expect(toSlackMrkdwn(md)).toBe(
			[
				"Results:",
				"",
				"```",
				"Name      Count  Link",
				"--------  -----  -------------------",
				"api           1  PR (https://x.io/1)",
				"web &amp; co    200  none",
				"```",
				"",
				"after",
			].join("\n"),
		);
	});
	test("tables without edge pipes, escaped pipes and short rows", () => {
		const md = "a | b\n--- | ---\nx \\| y | 2\nz";
		expect(toSlackMrkdwn(md)).toBe("```\na      b\n-----  -\nx | y  2\n```\nz");
	});
	test("a line with a pipe but no separator is plain text", () => {
		expect(toSlackMrkdwn("a | b\nc | d")).toBe("a | b\nc | d");
	});
});

describe("toSlackMrkdwn: a realistic answer", () => {
	test("converts a mixed answer", () => {
		const md = [
			"## Summary",
			"",
			"**Hotfix:** the sync job failed because `retry < 3`. See [run #42](https://ci.example.com/runs/42).",
			"",
			"- Root cause: *stale* cache",
			"- Fix: PR https://github.com/o/r/pull/7",
		].join("\n");
		expect(toSlackMrkdwn(md)).toBe(
			[
				"*Summary*",
				"",
				"*Hotfix:* the sync job failed because `retry &lt; 3`. See <https://ci.example.com/runs/42|run #42>.",
				"",
				"• Root cause: _stale_ cache",
				"• Fix: PR https://github.com/o/r/pull/7",
			].join("\n"),
		);
	});
});

describe("splitForSlack", () => {
	test("short text is one part", () => {
		expect(splitForSlack("hello")).toEqual({ parts: ["hello"], truncated: false });
	});
	test("empty text has no parts", () => {
		expect(splitForSlack("  \n ")).toEqual({ parts: [], truncated: false });
	});
	test("prefers paragraph boundaries", () => {
		const a = "a".repeat(60);
		const b = "b".repeat(30);
		const c = "c".repeat(60);
		const { parts, truncated } = splitForSlack(`${a}\n${b}\n\n${c}`, { maxChars: 100 });
		expect(parts).toEqual([`${a}\n${b}`, c]);
		expect(truncated).toBe(false);
	});
	test("falls back to line boundaries, then spaces, then a hard cut", () => {
		const line = "x".repeat(60);
		expect(splitForSlack(`${line}\n${line}`, { maxChars: 100 }).parts).toEqual([line, line]);
		const words = `${"w".repeat(70)} ${"v".repeat(70)}`;
		expect(splitForSlack(words, { maxChars: 100 }).parts).toEqual(["w".repeat(70), "v".repeat(70)]);
		const solid = "z".repeat(250);
		expect(splitForSlack(solid, { maxChars: 100 }).parts).toEqual(["z".repeat(100), "z".repeat(100), "z".repeat(50)]);
	});
	test("a hard cut does not split an entity or a Slack link", () => {
		const text = `${"a".repeat(98)}&amp;${"b".repeat(98)}`;
		const { parts } = splitForSlack(text, { maxChars: 100 });
		expect(parts[0]).toBe("a".repeat(98));
		expect(parts[1]?.startsWith("&amp;")).toBe(true);
		const link = `${"a".repeat(90)}<https://x.io|label>${"b".repeat(90)}`;
		const linked = splitForSlack(link, { maxChars: 100 }).parts;
		expect(linked[0]).toBe("a".repeat(90));
		expect(linked[1]?.startsWith("<https://x.io|label>")).toBe(true);
	});
	test("never exceeds maxChars and respects maxParts", () => {
		const text = Array.from({ length: 50 }, (_, i) => `Paragraph ${i} ${"lorem ".repeat(15)}`).join("\n\n");
		const { parts, truncated } = splitForSlack(text, { maxChars: 300, maxParts: 3 });
		expect(parts).toHaveLength(3);
		expect(truncated).toBe(true);
		for (const part of parts) expect(part.length).toBeLessThanOrEqual(300);
		expect(parts[2]?.endsWith("lorem")).toBe(true);
	});
	test("default limits are 3500 characters and 4 parts", () => {
		const text = Array.from({ length: 400 }, (_, i) => `line ${i} ${"x".repeat(80)}`).join("\n");
		const { parts, truncated } = splitForSlack(text);
		expect(parts).toHaveLength(4);
		expect(truncated).toBe(true);
		for (const part of parts) expect(part.length).toBeLessThanOrEqual(3500);
	});
	test("fits exactly when the text is within the parts", () => {
		const text = Array.from({ length: 4 }, (_, i) => `${i}`.repeat(90)).join("\n\n");
		const { parts, truncated } = splitForSlack(text, { maxChars: 100, maxParts: 4 });
		expect(parts).toHaveLength(4);
		expect(truncated).toBe(false);
	});
	test("a long code block is closed and reopened across parts", () => {
		const code = Array.from({ length: 30 }, (_, i) => `const line${i} = ${i}; // **x**`).join("\n");
		const text = `Intro paragraph.\n\n\`\`\`\n${code}\n\`\`\`\n\nOutro.`;
		const { parts, truncated } = splitForSlack(text, { maxChars: 200, maxParts: 10 });
		expect(truncated).toBe(false);
		expect(parts.length).toBeGreaterThan(2);
		for (const part of parts) {
			expect(part.length).toBeLessThanOrEqual(200);
			const fences = part.split("\n").filter((l) => l.startsWith("```")).length;
			expect(fences % 2).toBe(0);
		}
		// Rejoining the code lines gives back every line exactly once and in order.
		const codeLines = parts
			.join("\n")
			.split("\n")
			.filter((l) => l.startsWith("const "));
		expect(codeLines).toEqual(code.split("\n"));
		expect(parts.at(-1)?.endsWith("Outro.")).toBe(true);
	});
	test("a truncated last part inside code still closes the fence", () => {
		const code = Array.from({ length: 100 }, (_, i) => `echo ${i}`).join("\n");
		const { parts, truncated } = splitForSlack(`\`\`\`\n${code}\n\`\`\``, { maxChars: 120, maxParts: 2 });
		expect(truncated).toBe(true);
		expect(parts).toHaveLength(2);
		for (const part of parts) {
			expect(part.startsWith("```\n")).toBe(true);
			expect(part.endsWith("\n```")).toBe(true);
			expect(part.length).toBeLessThanOrEqual(120);
		}
	});
	test("a part does not end on an opening fence", () => {
		const text = `${"p".repeat(70)}\n\`\`\`\n${"c".repeat(60)}\n\`\`\``;
		const { parts } = splitForSlack(text, { maxChars: 80 });
		expect(parts[0]).toBe("p".repeat(70));
		expect(parts[1]).toBe(`\`\`\`\n${"c".repeat(60)}\n\`\`\``);
	});
	test("a very long single code line is hard-cut inside the fence", () => {
		const text = `\`\`\`\n${"q".repeat(250)}\n\`\`\``;
		const { parts } = splitForSlack(text, { maxChars: 100 });
		for (const part of parts) {
			expect(part.length).toBeLessThanOrEqual(100);
			expect(part.startsWith("```\n")).toBe(true);
			expect(part.endsWith("\n```")).toBe(true);
		}
		expect(parts.join("").replace(/[`\n]/g, "")).toBe("q".repeat(250));
	});
	test("works on converted Markdown", () => {
		const md = `# Report\n\n${Array.from({ length: 40 }, (_, i) => `- **item ${i}** [link](https://x.io/${i})`).join("\n")}`;
		const { parts } = splitForSlack(toSlackMrkdwn(md), { maxChars: 500 });
		expect(parts[0]?.startsWith("*Report*")).toBe(true);
		for (const part of parts) {
			expect(part.length).toBeLessThanOrEqual(500);
			expect(part).not.toMatch(/<[^>]*$/);
		}
	});
});
