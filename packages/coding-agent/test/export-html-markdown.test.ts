import { describe, expect, test } from "bun:test";
import * as vm from "node:vm";
import { type Element, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { Marked } from "@oh-my-pi/pi-utils/marked";

const [templateHtml, shellHtml, templateJs] = await Promise.all([
	Bun.file(new URL("../src/export/html/template.html.txt", import.meta.url)).text(),
	Bun.file(new URL("../src/export/html/shell.html", import.meta.url)).text(),
	Bun.file(new URL("../src/export/html/template.js", import.meta.url)).text(),
]);

interface MinimalMessageEntry {
	type: "message";
	id: string;
	parentId: string | null;
	timestamp: string;
	message: {
		role: "user" | "assistant";
		content: string | unknown[];
		timestamp: number;
	};
}

interface MinimalSession {
	header: {
		type: "session";
		version: number;
		id: string;
		timestamp: string;
		cwd: string;
	};
	entries: Array<MinimalMessageEntry | Record<string, unknown>>;
	leafId: string;
}

function renderSession(session: MinimalSession) {
	const { document, window } = parseHTML(templateHtml.replace("</body>", `${shellHtml}</body>`));
	const sessionData = document.getElementById("session-data");
	if (!sessionData) throw new Error("Export template is missing session data");
	sessionData.textContent = Buffer.from(JSON.stringify(session)).toBase64();
	Object.defineProperty(window, "location", {
		value: new URL("https://example.test/export.html"),
		configurable: true,
	});
	Object.defineProperty(window, "matchMedia", {
		value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
		configurable: true,
	});
	// linkedom's HTMLSelectElement.value is getter-only; template.js assigns it
	// under 'use strict', which would throw. Shim a writable value like a browser.
	const themeSelect = document.getElementById("theme-select");
	if (themeSelect) {
		let themeValue = "auto";
		Object.defineProperty(themeSelect, "value", {
			get: () => themeValue,
			set: next => {
				themeValue = String(next);
			},
			configurable: true,
		});
	}

	const context = vm.createContext({
		window,
		document,
		ompMarkdown: { Marked },
		hljs: {
			getLanguage: () => false,
			highlight: () => ({ value: "" }),
			highlightAuto: () => ({ value: "" }),
		},
		URL,
		URLSearchParams,
		TextDecoder,
		Uint8Array,
		atob,
		navigator: { clipboard: null },
		localStorage: { getItem: () => null, setItem() {} },
		setTimeout: () => 0,
		clearTimeout() {},
	});
	vm.runInContext(templateJs, context);
	return document;
}

function createSession(entries: MinimalSession["entries"], leafId: string, id: string): MinimalSession {
	return {
		header: {
			type: "session",
			version: 3,
			id,
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: "/tmp",
		},
		entries,
		leafId,
	};
}

function createDeepChainSession(depth: number): MinimalSession {
	const entries: MinimalMessageEntry[] = [
		{
			type: "message",
			id: "message-0",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: {
				role: "user",
				content: "root",
				timestamp: 0,
			},
		},
	];
	for (let i = 1; i < depth; i++) {
		entries.push({
			type: "message",
			id: `message-${i}`,
			parentId: `message-${i - 1}`,
			timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
			message: {
				role: "assistant",
				content: [],
				timestamp: i,
			},
		});
	}
	return createSession(entries, "message-0", "deep-chain-test");
}

function renderMarkdown(source: string): Element {
	const document = renderSession(
		createSession(
			[
				{
					type: "message",
					id: "message-1",
					parentId: null,
					timestamp: "2026-01-01T00:00:00.000Z",
					message: {
						role: "user",
						content: source,
						timestamp: 0,
					},
				},
			],
			"message-1",
			"markdown-test",
		),
	);

	const rendered = document.querySelector(".markdown-content");
	if (!rendered) throw new Error("Export viewer did not render Markdown content");
	return rendered;
}

describe("HTML export Markdown", () => {
	test("renders inline Markdown in ordered, unordered, and nested list items", () => {
		const rendered = renderMarkdown("**outside**\n\n- **bold** and *italic* and `code`\n  1. **nested**");

		expect(rendered.querySelector("p strong")?.textContent).toBe("outside");
		expect(rendered.querySelector("ul > li > strong")?.textContent).toBe("bold");
		expect(rendered.querySelector("ul > li > em")?.textContent).toBe("italic");
		expect(rendered.querySelector("ul > li > code")?.textContent).toBe("code");
		expect(rendered.querySelector("ol > li > strong")?.textContent).toBe("nested");
	});

	test("renders bold inline code before indented code blocks in ordered lists", () => {
		const rendered = renderMarkdown(`1. **\`Crew Ship\`** — description
   \`\`\`json
   { "crew": "..." }
   \`\`\`

2. **\`Hover Ship\`** — description
   \`\`\`json
   { "crew": "..." }
   \`\`\``);

		const names = [...rendered.querySelectorAll("ol > li > p > strong > code")].map(element => element.textContent);
		expect(names).toEqual(["Crew Ship", "Hover Ship"]);
	});

	test("renders raw HTML, unsafe links and remote images inert", () => {
		const rendered = renderMarkdown(
			[
				"<img src=x onerror=alert(1)>",
				"inline <img src=x onerror=alert(2)> [a](javascript:alert(1)) [ctl](\u0001javascript:alert(1)) [d](data:text/html,x)",
				'![](https://evil.example/x.png) ![remote <b>](//evil.example/y.png "t") ![rel](z.png)',
			].join("\n\n"),
		);

		expect(rendered.querySelectorAll("img, a, b, script").length).toBe(0);
		expect(rendered.textContent).toContain("<img src=x onerror=alert(1)>");
		expect(rendered.textContent).toContain("inline <img src=x onerror=alert(2)> a ctl d");
		expect(rendered.textContent).toContain("remote <b> rel");
		expect(rendered.innerHTML).not.toContain("evil.example");
	});

	test("keeps web and mail links and embedded images without letting titles add attributes", () => {
		const rendered = renderMarkdown(
			`[**web**](https://example.com/?a=1&b=2 'x" onmouseover="alert(1)') [mail](mailto:a@b.test) ![p" onerror="alert(1)](data:image/png;base64,AA== 'y" onload="alert(1)')`,
		);

		const [web, mail] = rendered.querySelectorAll("a");
		expect(web?.getAttribute("href")).toBe("https://example.com/?a=1&b=2");
		expect(web?.getAttribute("title")).toBe('x" onmouseover="alert(1)');
		expect(web?.hasAttribute("onmouseover")).toBe(false);
		expect(web?.querySelector("strong")?.textContent).toBe("web");
		expect(mail?.getAttribute("href")).toBe("mailto:a@b.test");
		const image = rendered.querySelector("img");
		expect(image?.getAttribute("src")).toBe("data:image/png;base64,AA==");
		expect(image?.getAttribute("alt")).toBe('p" onerror="alert(1)');
		expect(image?.getAttribute("title")).toBe('y" onload="alert(1)');
		expect(image?.hasAttribute("onerror")).toBe(false);
		expect(image?.hasAttribute("onload")).toBe(false);
	});

	test("hides advisory wrapper tags but keeps their content", () => {
		const rendered = renderMarkdown('<advisory severity="info">\nKeep **this** advice.\n</advisory>');

		expect(rendered.textContent?.trim()).toBe("Keep this advice.");
	});

	test("keeps quote-bearing image types, image data and entry ids inside their attributes", () => {
		const mimeType = 'image/png" onerror="alert(1)';
		const data = 'AA=="><script>alert(2)</script><i title="';
		const image = { type: "image", mimeType, data };
		const timestamp = "2026-01-01T00:00:00.000Z";
		const userId = 'u" onclick="alert(3)';
		const assistantId = 'a"><script>alert(4)</script>';
		const toolCall = { type: "toolCall", id: "t", name: "read", arguments: {} };
		const document = renderSession(
			createSession(
				[
					{ type: "message", id: userId, parentId: null, timestamp, message: { role: "user", content: [image] } },
					{
						type: "message",
						id: assistantId,
						parentId: userId,
						timestamp,
						message: { role: "assistant", content: [image, toolCall] },
					},
				],
				assistantId,
				"hostile-attributes",
			),
		);

		const messages = document.querySelector("#messages");
		const images = [...(messages?.querySelectorAll("img") ?? [])];
		const src = `data:${mimeType};base64,${data}`;
		expect(images.map(img => img.getAttribute("src"))).toEqual([src, src]);
		expect(messages?.querySelectorAll("[onerror], [onclick], script, i").length).toBe(0);
		expect(messages?.querySelector(".user-message")?.getAttribute("id")).toBe(`entry-${userId}`);
		const copyButtons = [...(messages?.querySelectorAll(".copy-link-btn") ?? [])];
		expect(copyButtons.map(button => button.getAttribute("data-entry-id"))).toEqual([userId, assistantId]);
		expect(messages?.querySelector(".message-images[id]")?.getAttribute("id")).toBe(`entry-${assistantId}-block-0`);
		expect(messages?.querySelector("omp-tool-view")?.getAttribute("id")).toBe(`entry-${assistantId}-block-1`);
	});

	test("shows markup in unvalidated entry fields as text in the transcript and the tree", () => {
		const markup = "<img src=x onerror=alert(1)>";
		const messages = [
			{ role: "user", content: "start" },
			{ role: "bashExecution", command: "ls", output: "", exitCode: markup },
			{ role: "jsExecution", code: "1", output: "", exitCode: markup },
			{ role: "toolResult", toolCallId: "gone", toolName: markup, content: [] },
			{ role: markup, content: [] },
		];
		const hostile = [
			...messages.map(message => ({ type: "message", message })),
			{ type: "compaction", tokensBefore: markup, summary: "s" },
			{ type: "thinking_level_change", thinkingLevel: markup },
			{ type: markup },
		];
		const entries = hostile.map((entry, i) => ({
			...entry,
			id: `e${i}`,
			parentId: i === 0 ? null : `e${i - 1}`,
			timestamp: "2026-01-01T00:00:00.000Z",
		}));
		const document = renderSession(createSession(entries, `e${entries.length - 1}`, "hostile-fields"));
		document.querySelector('.filter-btn[data-filter="all"]')?.click();

		expect(document.querySelectorAll("#messages img, .tree-content img").length).toBe(0);
		const transcript = document.querySelector("#messages")?.textContent;
		expect(transcript?.split(`(exit ${markup})`).length).toBe(3);
		expect(transcript?.split(`Compacted from ${markup} tokens`).length).toBe(3);
		const tree = [...document.querySelectorAll(".tree-content")].map(node => node.textContent);
		expect(tree.filter(text => text === `[${markup}]`).length).toBe(3);
		expect(tree).toContain(`[thinking: ${markup}]`);
	});

	test("renders a deep valid conversation tree without overflowing the call stack", () => {
		const document = renderSession(createDeepChainSession(30_000));

		expect(document.querySelectorAll(".tree-node").length).toBe(1);
		expect(document.querySelector(".tree-node.active")?.getAttribute("data-id")).toBe("message-0");
		expect(document.querySelector("#messages")?.textContent).toContain("root");
	});
});
