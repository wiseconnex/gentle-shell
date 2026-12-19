import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILT_IN_LOGO, DEFAULT_BRANDING, brandForeground, getBranding, headerBrand, paintGradient, paintGradientAt, paintHex, shellBarBrand } from "../lib/branding.ts";
import { stripAnsi } from "../lib/terminal-theme.ts";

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
	assert.equal(branding.gradient, null);
	assert.equal(branding.logoGradient, null);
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
	// The fork ships its own wise flow logo now: the asset must still honor the
	// built-in geometry contract (same row count, no wider than the built-in).
	assert.equal(asset.length, textLogo.length, "shipped logo keeps the 11-row contract");
	assert.ok(asset.every((row) => row.length <= Math.max(...textLogo.map((r) => r.length))), "shipped logo fits the built-in width");
	assert.notDeepEqual(asset, textLogo, "the fork ships a custom logo, not the built-in one");
});

test("a valid gradient is parsed, an invalid one is ignored", (t) => {
	const dir = brandingDir(t, { "branding.json": customConfig({ gradient: { from: "#e2c187", to: "#8f6f3f" } }) });
	assert.deepEqual(getBranding({ GENTLE_SHELL_BRANDING_DIR: dir }).gradient, { from: "#e2c187", to: "#8f6f3f" });
	for (const bad of [
		"gold", 42, null, [],
		{},
		{ from: "#e2c187" },
		{ to: "#8f6f3f" },
		{ from: "orange", to: "#8f6f3f" },
		{ from: "#e2c187", to: "#f00" },
		{ from: "#e2c187", to: "#8f6f3fff" },
		{ from: "#e2c187", to: "ff8800" },
	]) {
		const invalid = brandingDir(t, { "branding.json": customConfig({ gradient: bad }) });
		assert.equal(getBranding({ GENTLE_SHELL_BRANDING_DIR: invalid }).gradient, null, JSON.stringify(bad));
	}
	// An absent gradient keeps the default.
	assert.equal(getBranding({ GENTLE_SHELL_BRANDING_DIR: brandingDir(t, { "branding.json": customConfig({}) }) }).gradient, null);
});

// Same validation as `gradient`: a valid pair is parsed, anything else is ignored.
test("a valid logoGradient is parsed, an invalid one is ignored", (t) => {
	const dir = brandingDir(t, { "branding.json": customConfig({ logoGradient: { from: "#b89c6b", to: "#6d5529" } }) });
	assert.deepEqual(getBranding({ GENTLE_SHELL_BRANDING_DIR: dir }).logoGradient, { from: "#b89c6b", to: "#6d5529" });
	for (const bad of [
		"gold", 42, null, [],
		{},
		{ from: "#b89c6b" },
		{ to: "#6d5529" },
		{ from: "orange", to: "#6d5529" },
		{ from: "#b89c6b", to: "#f00" },
		{ from: "#b89c6b", to: "#6d5529ff" },
	]) {
		const invalid = brandingDir(t, { "branding.json": customConfig({ logoGradient: bad }) });
		assert.equal(getBranding({ GENTLE_SHELL_BRANDING_DIR: invalid }).logoGradient, null, JSON.stringify(bad));
	}
	// An absent logoGradient keeps the default.
	assert.equal(getBranding({ GENTLE_SHELL_BRANDING_DIR: brandingDir(t, { "branding.json": customConfig({}) }) }).logoGradient, null);
});

// The shipped fork-local branding ships the wise flow gradient.
const SHIPPED_GRADIENT = { from: "#e2c187", to: "#8f6f3f" };
// ...and a darker gradient for the startup banner's logo cells only.
const SHIPPED_LOGO_GRADIENT = { from: "#b89c6b", to: "#6d5529" };

test("the gradient wins over headerColor for the brand foreground", () => {
	const fg = (role: string, text: string) => `<${role}>${text}</${role}>`;
	const branding = { ...DEFAULT_BRANDING, headerColor: "#ff8800", gradient: SHIPPED_GRADIENT };
	const painted = brandForeground(branding, "accent", "✿ x", fg);
	assert.equal(painted, paintGradient("#e2c187", "#8f6f3f", "✿ x"), "the whole text carries the gradient");
	assert.doesNotMatch(painted, /\x1b\[38;2;255;136;0m/, "headerColor loses");
	assert.doesNotMatch(painted, /<accent>/, "the theme role loses");
	// Without a gradient the fork headerColor still wins over the role.
	assert.equal(brandForeground({ ...branding, gradient: null }, "accent", "✿", fg), paintHex("#ff8800", "✿"));
});

test("paintGradient interpolates linearly and keeps the text", () => {
	const painted = paintGradient("#000000", "#ffffff", "abc");
	assert.equal(stripAnsi(painted), "abc", "every character survives, uncolored text is byte-identical");
	assert.equal(painted,
		"\x1b[38;2;0;0;0ma\x1b[39m\x1b[38;2;128;128;128mb\x1b[39m\x1b[38;2;255;255;255mc\x1b[39m",
		"endpoints and midpoint interpolate linearly, each char reset to the default foreground");
	// Spaces stay plain; they still occupy a position.
	assert.equal(paintGradient("#000000", "#ffffff", "a c"),
		"\x1b[38;2;0;0;0ma\x1b[39m \x1b[38;2;255;255;255mc\x1b[39m");
	// A single character sits at the `from` endpoint.
	assert.equal(paintGradient("#000000", "#ffffff", "✿"), "\x1b[38;2;0;0;0m✿\x1b[39m");
});

test("paintGradientAt interpolates a single position with clamping", () => {
	assert.equal(paintGradientAt("#000000", "#ffffff", 0, "x"), "\x1b[38;2;0;0;0mx\x1b[39m");
	assert.equal(paintGradientAt("#000000", "#ffffff", 0.5, "x"), "\x1b[38;2;128;128;128mx\x1b[39m");
	assert.equal(paintGradientAt("#000000", "#ffffff", 1, "x"), "\x1b[38;2;255;255;255mx\x1b[39m");
	assert.equal(paintGradientAt("#000000", "#ffffff", 2, "x"), paintGradientAt("#000000", "#ffffff", 1, "x"), "t clamps to 1");
	assert.equal(paintGradientAt("#000000", "#ffffff", -1, "x"), paintGradientAt("#000000", "#ffffff", 0, "x"), "t clamps to 0");
});

test("the shipped branding directory resolves to the wise flow brand", (t) => {
	// The repo's branding/ ships the fork's brand (wise flow); without the env
	// override the loader resolves it module-relatively and reads it.
	const branding = getBranding({});
	assert.equal(branding.name, "wise flow");
	assert.equal(branding.glyph, "❖");
	assert.equal(branding.headerColor, "#e2c187");
	assert.deepEqual(branding.gradient, SHIPPED_GRADIENT, "the shipped branding ships the Wise gradient");
	assert.deepEqual(branding.logoGradient, SHIPPED_LOGO_GRADIENT, "the shipped branding ships the darker logo gradient");
	assert.equal(branding.logo.length, BUILT_IN_LOGO.length);
	assert.notDeepEqual(branding.logo, BUILT_IN_LOGO);
	assert.ok(branding.mark.includes("<svg"), "the shipped mark is the Wise logo svg");
	assert.equal(branding.markAscii.length, 17, "the shipped big mark is the 4-petal isotipo in braille");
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


test("logo.markAsciiFile replaces the big mark when valid and is ignored when invalid", (t) => {
	const dir = brandingDir(t, {
		"branding.json": config({ name: "wise flow", glyph: "❖", headerColor: "", logo: { markAsciiFile: "assets/mark.txt" } }),
		"assets/mark.txt": "MARK\nMARK\n",
	});
	assert.deepEqual(getBranding({ GENTLE_SHELL_BRANDING_DIR: dir }).markAscii, ["MARK", "MARK"]);
	const tooWide = brandingDir(t, {
		"branding.json": config({ name: "wise flow", logo: { markAsciiFile: "assets/mark.txt" } }),
		"assets/mark.txt": "X".repeat(61) + "\n",
	});
	assert.deepEqual(getBranding({ GENTLE_SHELL_BRANDING_DIR: tooWide }).markAscii, []);
	const traversal = brandingDir(t, {
		"branding.json": config({ name: "wise flow", logo: { markAsciiFile: "../secrets.txt" } }),
	});
	assert.deepEqual(getBranding({ GENTLE_SHELL_BRANDING_DIR: traversal }).markAscii, []);
});
