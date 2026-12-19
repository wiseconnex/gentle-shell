import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderSidebarBanner } from "../lib/shell-sidebar-banner.ts";
import { paintGradient } from "../lib/branding.ts";
import { stripAnsi } from "../lib/terminal-theme.ts";

// Keep these render tests on the built-in default branding (the shipped
// branding/ dir carries the fork's Wise Code brand).
process.env.GENTLE_SHELL_BRANDING_DIR = "/nonexistent-gentle-branding";

const plain = { fg: (_role: string, text: string) => text, bold: (text: string) => text };
test("sidebar heading is only the centered literal product label", () => {
	const label = "✿ Gentle Shell ✿";
	for (const width of [0, 1, 8, 11, 15, 16, 17, 20, 21, 30, 45, 46, 80]) {
		const lines = renderSidebarBanner(plain, width);
		const space = width - visibleWidth(label);
		assert.deepEqual(lines, space >= 0 ? [" ".repeat(Math.floor(space / 2)) + label + " ".repeat(Math.ceil(space / 2))] : []);
		assert.ok(lines.every((line) => visibleWidth(line) === width));
	}
});

test("heading uses the current theme on every render", () => {
	let palette = "dark";
	const theme = { ...plain, fg: (role: string, text: string) => `<${palette}:${role}>${text}` };
	assert.equal(renderSidebarBanner(theme, 46)[0].trim(), "<dark:accent>✿ <dark:text>Gentle Shell <dark:accent>✿");
	palette = "light";
	assert.equal(renderSidebarBanner(theme, 46)[0].trim(), "<light:accent>✿ <light:text>Gentle Shell <light:accent>✿");
});

test("branding overrides the banner name and paints only the glyphs with the fork headerColor", (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), "gp-banner-branding-"));
	writeFileSync(join(dir, "branding.json"), JSON.stringify({ name: "Acme Shell", glyph: "◆", headerColor: "#ff8800" }));
	const previous = process.env.GENTLE_SHELL_BRANDING_DIR;
	process.env.GENTLE_SHELL_BRANDING_DIR = dir;
	t.after(() => {
		if (previous === undefined) delete process.env.GENTLE_SHELL_BRANDING_DIR;
		else process.env.GENTLE_SHELL_BRANDING_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	});
	const label = "◆ Acme Shell ◆";
	for (const width of [0, 17, 20, 46, 80]) {
		const lines = renderSidebarBanner(plain, width);
		const space = width - visibleWidth(label);
		const stripped = lines.map(stripAnsi);
		assert.deepEqual(stripped, space >= 0 ? [" ".repeat(Math.floor(space / 2)) + label + " ".repeat(Math.ceil(space / 2))] : []);
		assert.ok(lines.every((line) => visibleWidth(line) === width));
	}
	// The name keeps the text role; only the brand glyphs carry the raw color.
	const theme = { ...plain, fg: (role: string, text: string) => `<${role}>${text}</${role}>` };
	const line = renderSidebarBanner(theme, 46)[0]!;
	assert.ok(line.includes("\x1b[38;2;255;136;0m◆\x1b[39m <text>Acme Shell</text> \x1b[38;2;255;136;0m◆\x1b[39m"), line);
	assert.doesNotMatch(line, /<accent>/);
	assert.equal(stripAnsi(line).trim(), "◆ <text>Acme Shell</text> ◆");
});

// A gradient instead paints the whole label (glyph name glyph) and never
// touches the theme roles.
test("a branding gradient paints the whole heading, not just the glyphs", (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), "gp-banner-gradient-"));
	writeFileSync(join(dir, "branding.json"), JSON.stringify({ name: "Acme Shell", glyph: "◆", headerColor: "#ff8800", gradient: { from: "#000000", to: "#ffffff" } }));
	const previous = process.env.GENTLE_SHELL_BRANDING_DIR;
	process.env.GENTLE_SHELL_BRANDING_DIR = dir;
	t.after(() => {
		if (previous === undefined) delete process.env.GENTLE_SHELL_BRANDING_DIR;
		else process.env.GENTLE_SHELL_BRANDING_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	});
	const label = "◆ Acme Shell ◆";
	const theme = { ...plain, fg: (role: string, text: string) => `<${role}>${text}</${role}>` };
	for (const width of [0, 17, 20, 46, 80]) {
		const lines = renderSidebarBanner(theme, width);
		const space = width - visibleWidth(label);
		assert.deepEqual(lines.map(stripAnsi), space >= 0 ? [" ".repeat(Math.floor(space / 2)) + label + " ".repeat(Math.ceil(space / 2))] : []);
		assert.ok(lines.every((line) => visibleWidth(line) === width));
	}
	const line = renderSidebarBanner(theme, 46)[0]!;
	assert.equal(line.trim(), paintGradient("#000000", "#ffffff", label), "the whole label is gradient-painted");
	assert.doesNotMatch(line, /<accent>|<text>/, "no theme role tags when the gradient paints");
	assert.doesNotMatch(line, /\x1b\[38;2;255;136;0m/, "headerColor loses to the gradient");
});
