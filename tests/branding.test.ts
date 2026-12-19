import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILT_IN_LOGO, DEFAULT_BRANDING, getBranding, headerBrand, paintHex, shellBarBrand } from "../lib/branding.ts";

// A fork-local branding directory: its absolute path is handed to the loader as
// GENTLE_SHELL_BRANDING_DIR, so no test touches process.env or the real home.
function brandingDir(t: TestContext, files: Record<string, string> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "gp-branding-"));
	for (const [name, content] of Object.entries(files)) {
		mkdirSync(join(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), content);
	}
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const config = (value: unknown) => JSON.stringify(value);
const customConfig = (overrides: Record<string, unknown>) => config({
	name: "Gentle Shell", glyph: "✿", headerColor: "", logo: { asciiFile: "assets/logo-ascii.txt", mark: "" }, ...overrides,
});

const ASCII = "assets/logo-ascii.txt";
const MARK = "assets/mark.svg";

test("an absent branding file resolves to the exact defaults", (t) => {
	const dir = brandingDir(t);
	const branding = getBranding({ GENTLE_SHELL_BRANDING_DIR: dir });
	assert.deepEqual(branding, DEFAULT_BRANDING);
	assert.equal(branding.name, "Gentle Shell");
	assert.equal(branding.glyph, "✿");
	assert.equal(branding.headerColor, "");
	assert.equal(branding.mark, "");
	assert.deepEqual(branding.logo, BUILT_IN_LOGO);
});

test("a malformed or non-object branding file resolves to the exact defaults", (t) => {
	for (const content of ["{not json", "null", "[1, 2]", '"Gentle Shell"']) {
		const dir = brandingDir(t, { "branding.json": content });
		assert.deepEqual(getBranding({ GENTLE_SHELL_BRANDING_DIR: dir }), DEFAULT_BRANDING, content);
	}
});

test("custom name, glyph and headerColor are honored", (t) => {
	const dir = brandingDir(t, { "branding.json": customConfig({ name: "Acme Shell", glyph: "◆", headerColor: "#ff8800" }) });
	const branding = getBranding({ GENTLE_SHELL_BRANDING_DIR: dir });
	assert.equal(branding.name, "Acme Shell");
	assert.equal(branding.glyph, "◆");
	assert.equal(branding.headerColor, "#ff8800");
});

test("an empty name or glyph falls back to its default", (t) => {
	const dir = brandingDir(t, { "branding.json": customConfig({ name: "  ", glyph: "" }) });
	const branding = getBranding({ GENTLE_SHELL_BRANDING_DIR: dir });
	assert.equal(branding.name, "Gentle Shell");
	assert.equal(branding.glyph, "✿");
});

test("an invalid headerColor is ignored, not an error", (t) => {
	for (const bad of ["orange", "#f00", "#ff8800ff", "#ff88 00", "ff8800", 42, null]) {
		const dir = brandingDir(t, { "branding.json": customConfig({ headerColor: bad }) });
		assert.equal(getBranding({ GENTLE_SHELL_BRANDING_DIR: dir }).headerColor, "", String(bad));
	}
});

test("the built-in logo rows are pinned to the startup-banner constant and the shipped asset", (t) => {
	const source = readFileSync(new URL("../extensions/startup-banner.ts", import.meta.url), "utf8");
	const textLogo = JSON.parse(source.match(/const TEXT_LOGO = (\[[\s\S]*?\]);/)![1].replace(/,\s*]/, "]")) as string[];
	const asset = readFileSync(new URL("../branding/assets/logo-ascii.txt", import.meta.url), "utf8").replace(/\r\n?/g, "\n").split("\n");
	while (asset.length > 0 && asset[asset.length - 1] === "") asset.pop();
	assert.deepEqual([...BUILT_IN_LOGO], textLogo, "lib/branding.ts embeds TEXT_LOGO verbatim");
	// The fork ships its own Wise Code logo now: the asset must still honor the
	// built-in geometry contract (same row count, no wider than the built-in).
	assert.equal(asset.length, textLogo.length, "shipped logo keeps the 11-row contract");
	assert.ok(asset.every((row) => row.length <= Math.max(...textLogo.map((r) => r.length))), "shipped logo fits the built-in width");
	assert.notDeepEqual(asset, textLogo, "the fork ships a custom logo, not the built-in one");
});

test("the shipped branding directory resolves to the Wise Code brand", (t) => {
	// The repo's branding/ ships the fork's brand (Wise Code); without the env
	// override the loader resolves it module-relatively and reads it.
	const branding = getBranding({});
	assert.equal(branding.name, "Wise Code");
	assert.equal(branding.glyph, "❖");
	assert.equal(branding.headerColor, "#e2c187");
	assert.equal(branding.logo.length, BUILT_IN_LOGO.length);
	assert.notDeepEqual(branding.logo, BUILT_IN_LOGO);
	assert.ok(branding.mark.includes("<svg"), "the shipped mark is the Wise logo svg");
	assert.notEqual(branding.name, DEFAULT_BRANDING.name);
});

test("a custom asciiFile within the row-count and width contract replaces the logo", (t) => {
	const custom = [
		"   AAAA   ",
		"  AAAAAA  ",
		" AA    AA ",
		"AAAAAAAAAA",
		"AAAAAAAAAA",
		"AA    AA",
		"AA    AA",
		"  AAAA  ",
		"  AAAA  ",
		"    AA    ",
		"   AAAA   ",
	];
	assert.equal(custom.length, BUILT_IN_LOGO.length);
	const dir = brandingDir(t, {
		"branding.json": customConfig({ logo: { asciiFile: "custom/logo.txt" } }),
		"custom/logo.txt": custom.join("\n") + "\n",
	});
	assert.deepEqual(getBranding({ GENTLE_SHELL_BRANDING_DIR: dir }).logo, custom);
});

test("a wrong row count, an over-wide row or an empty logo file falls back to the built-in logo", (t) => {
	const cases: Array<[string, string, string]> = [
		["too few rows", "assets/short.txt", "only\none\nrow"],
		["too many rows", "assets/long.txt", Array.from({ length: BUILT_IN_LOGO.length + 1 }, () => "row").join("\n")],
		["over-wide row", "assets/wide.txt", "a".repeat(121) + "\n" + Array.from({ length: BUILT_IN_LOGO.length - 1 }, () => "row").join("\n")],
		["empty file", "assets/empty.txt", ""],
		["missing file", "assets/gone.txt", undefined as unknown as string],
	];
	for (const [label, file, content] of cases) {
		const files: Record<string, string> = { "branding.json": customConfig({ logo: { asciiFile: file } }) };
		if (content !== undefined) files[file] = content;
		const dir = brandingDir(t, files);
		const branding = getBranding({ GENTLE_SHELL_BRANDING_DIR: dir });
		assert.deepEqual(branding.logo, [...BUILT_IN_LOGO], label);
		assert.equal(branding.name, "Gentle Shell", "the logo fallback keeps the other fields");
	}
});

test("logo and mark paths outside the branding dir are rejected", (t) => {
	const outside = mkdtempSync(join(tmpdir(), "gp-branding-outside-"));
	writeFileSync(join(outside, "secret.txt"), "TOP SECRET\n");
	writeFileSync(join(outside, "mark.svg"), "<svg>leak</svg>");
	t.after(() => rmSync(outside, { recursive: true, force: true }));
	const dir = brandingDir(t, {
		"branding.json": config({
			name: "Gentle Shell", glyph: "✿", headerColor: "",
			logo: { asciiFile: "../secret.txt", mark: join(outside, "mark.svg") },
		}),
	});
	const branding = getBranding({ GENTLE_SHELL_BRANDING_DIR: dir });
	assert.deepEqual(branding.logo, [...BUILT_IN_LOGO], "traversal cannot leave the branding dir");
	assert.equal(branding.mark, "", "absolute paths cannot leave the branding dir");
});

test("a mark svg inside the branding dir is loaded, an unreadable one falls back to empty", (t) => {
	const withMark = brandingDir(t, {
		"branding.json": customConfig({ logo: { asciiFile: ASCII, mark: MARK } }),
		[MARK]: "<svg xmlns='http://www.w3.org/2000/svg'></svg>\n",
	});
	assert.equal(getBranding({ GENTLE_SHELL_BRANDING_DIR: withMark }).mark, "<svg xmlns='http://www.w3.org/2000/svg'></svg>\n");
	const emptyMark = brandingDir(t, {
		"branding.json": customConfig({ logo: { asciiFile: ASCII, mark: MARK } }),
		[MARK]: "",
	});
	assert.equal(getBranding({ GENTLE_SHELL_BRANDING_DIR: emptyMark }).mark, "");
});

test("an absolute GENTLE_SHELL_BRANDING_DIR wins over the shipped defaults; a relative one is ignored", (t) => {
	const dir = brandingDir(t, { "branding.json": customConfig({ name: "Acme Shell", glyph: "◆", headerColor: "#00ff88" }) });
	const absolute = getBranding({ GENTLE_SHELL_BRANDING_DIR: dir });
	assert.equal(absolute.name, "Acme Shell");
	assert.equal(absolute.glyph, "◆");
	assert.equal(absolute.headerColor, "#00ff88");
	// A relative override would depend on the cwd, so it is ignored and the
	// shipped fork-local defaults resolve.
	const relativeIgnored = getBranding({ GENTLE_SHELL_BRANDING_DIR: "branding" });
	assert.deepEqual(relativeIgnored, getBranding({}), "a relative override falls back to the shipped branding");
	assert.deepEqual(DEFAULT_BRANDING, getBranding({ GENTLE_SHELL_BRANDING_DIR: "/nonexistent-gentle-branding" }));
});

test("the brand labels keep today's byte-identical strings at the defaults", () => {
	assert.equal(shellBarBrand(DEFAULT_BRANDING), "✿ gentle shell");
	assert.equal(headerBrand(DEFAULT_BRANDING), "✿ Gentle Shell");
	const custom = { ...DEFAULT_BRANDING, name: "Acme Shell", glyph: "◆" };
	assert.equal(shellBarBrand(custom), "◆ Acme Shell");
	assert.equal(headerBrand(custom), "◆ Acme Shell");
});

test("paintHex emits a truecolor foreground with a clean reset", () => {
	assert.equal(paintHex("#ff8800", "✿"), "\x1b[38;2;255;136;0m✿\x1b[39m");
	assert.equal(paintHex("#000000", "x"), "\x1b[38;2;0;0;0mx\x1b[39m");
});
