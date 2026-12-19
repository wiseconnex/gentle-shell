// Fork-local branding (the `branding/` section): the product name, glyph, brand
// header color and logo a fork may change without touching theme files or the
// upstream proposal surface. Everything here is strict-but-lenient: a missing,
// unreadable or malformed piece is ignored and the day-one default is used, so
// this loader can never throw or take a session down.
//
// Where the resolved values are applied:
// - the TUI shell bar brand segment and the header/title-row brand (lib/shell-bar.ts),
// - the sidebar banner (lib/shell-sidebar-banner.ts),
// - the startup banner logo (extensions/startup-banner.ts),
// - the Herdr Desktop sidebar brand row (herdr/mods/gentle-sidebar, via its
//   generated `branding.generated.js`).
//
// Themes stay independent: `headerColor` paints only the brand section with a
// raw truecolor foreground and never adds or replaces a theme role. When it is
// empty, every surface behaves exactly as before. An optional brand color
// `gradient` (two hex endpoints) paints those same brand surfaces from left to
// right and wins over `headerColor` for the brand paint. An optional
// `logoGradient` re-paints only the startup banner's logo cells with its own
// pair, falling back to `gradient` when absent.

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gentlePiConfigHome } from "./agent-home.ts";

export const DEFAULT_BRANDING_NAME = "Gentle Shell";
export const DEFAULT_BRANDING_GLYPH = "✿";

// The built-in startup-banner logo, copied verbatim from TEXT_LOGO in
// extensions/startup-banner.ts (which stays the source of the banner's
// letter-span math). Pinned byte-identical to that constant and to
// branding/assets/logo-ascii.txt by tests/branding.test.ts.
export const BUILT_IN_LOGO: readonly string[] = [
	"                  ▄▄▄▀▀▀▀▀██                                ▄▄▀▄▄          ▄▄█▀▀▀██   ▄▄▀██               ▄▄▀▄▄   ▄▄▀▄▄",
	"              ▄▄█▀▀▒▒▒▒▒▄▄█▀▒                   ▄██     ▄▄█▀█▄█▀▒▒       ▄█▀▀▒▒▒▄█▀▒ ▄██▄█▀▒           ▄▄█▀█▄█▀▄▄█▀█▄█▀▒",
	"          ▄▄██▀▒▒▒▒▒▄▄▄▀▀▒▒▒▒        ▄▄▄  ▀▀▀▀██▀▀▀▀▀███▀█▄▀▀▒▒▒▒      ██▄▄▒▒▒▒▒▒▒ ▄██▀▀▒▒▒          ▄██▀█▄▀▀▄██▀█▄▀▀▒▒▒",
	"        ▄██▀▒▒▒▒     ▒▒▄▄█ ▄▄▄▀██ ▄▄▄▀▀▀▄  ▄██▀▒▒▒▒▄██▀▀▀▒▄▄███         ▀▀▀██▄▄  ▄██▀▒▄▄▀██   ▄▄▀▀██ ██▀▀▀▒▒▒██▀▀▀▒▒▒",
	"       ██▀▒▒▒     ▄▄▄███▀▄██▀▀▀▄▄██▀▀▄█▀▄▄██▀▒▒▒▄▄██▀▒▒▄██▀▀▀▄▄      ▄▄     ▀██▄▄██▀▄██▀██▒  ▄██▄▄▀▒ █▀▒▒▒   █▀▒▒▒",
	"       ▀█▄▄▄▄▄▀▀▀█▄▄███▄▒▀▀▀▀▀▀▒▀▀▒▒▀▀▀▀▒██▄▄▀▀▀ ▀█▄▀▀▀ ▀▀▀▀▀▒▒      ▀█▄▄▄▄█▀▀▒▒▀▀▒▒▀▀▒ ██▄▄▀▀█▄▄▄▄▀▀█▄▄▀▀▀▄▄▀█▄▄▀▀▀",
	"        ▒▄▄▄█▀▀▀█▄█▀▀▒▒▒▒ ▒▒▒▒▒▒ ▒▒  ▒▒▒▒ ▒▒▒▒▒▒▒ ▒▒▒▒▒▒ ▒▒▒▒▒        ▒▀▀▀▀▒▒▒▒  ▒▒▒▒▒▒ ▒▒▒▒▒ ▒▒▒▒▒▒  ▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒",
	"     ▄▄▀▀ ▒▒▒▒▄██▀▒▒▒▒",
	"   ▄█ ▒▒▒▄▄██▀▀▒▒▒▒",
	"    ▀▀▀▀▀▀▒▒▒▒▒▒",
	"     ▒▒▒▒▒▒",
];

const BUILT_IN_LOGO_ROWS = BUILT_IN_LOGO.length;
const BUILT_IN_LOGO_MAX_WIDTH = Math.max(...BUILT_IN_LOGO.map((row) => row.length));

/** A linear brand color gradient: two `#rrggbb` endpoints, `from` (left) to `to` (right). */
export interface BrandingGradient {
	from: string;
	to: string;
}

/** The fork-local branding values, all resolved: a custom logo is validated against the built-in geometry. */
export interface Branding {
	/** The product name shown by the shell bar, sidebar banner, banner fallback and Herdr brand row. */
	name: string;
	/** The brand glyph shown beside the name. */
	glyph: string;
	/** "" keeps today's theme accent; a `#rrggbb` hex paints the brand section with a raw truecolor foreground. */
	headerColor: string;
	/** Set, the brand paint interpolates from `from` to `to` across the whole brand text and wins over `headerColor`; null keeps today's paint. */
	gradient: BrandingGradient | null;
	/** Set, the startup banner's logo cells interpolate from `from` to `to` with this pair instead of `gradient`; null falls back to `gradient`. */
	logoGradient: BrandingGradient | null;
	/** The startup banner's logo rows: the custom file when valid, else the built-in logo. */
	logo: string[];
	/** The mark SVG source when `logo.mark` resolves inside the branding dir, else "". */
	mark: string;
	/** The startup banner's big mark rows (the fork's isotipo) from `logo.markAsciiFile`; empty keeps the built-in rose. */
	markAscii: string[];
}

const DEFAULT_BRANDING_FROZEN: Branding = Object.freeze({
	name: DEFAULT_BRANDING_NAME,
	glyph: DEFAULT_BRANDING_GLYPH,
	headerColor: "",
	gradient: null,
	logoGradient: null,
	logo: [...BUILT_IN_LOGO],
	mark: "",
	markAscii: [],
});

/** The exact day-one branding: today's values, byte-identical on every surface. */
export const DEFAULT_BRANDING: Branding = DEFAULT_BRANDING_FROZEN;

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const BRANDING_DIR_ENV = "GENTLE_SHELL_BRANDING_DIR";

function isNonEmptyText(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

// Two hex endpoints, or no gradient: an empty, absent or malformed value is
// ignored, never an error.
function parseGradient(value: unknown): BrandingGradient | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const from = typeof record.from === "string" ? record.from : "";
	const to = typeof record.to === "string" ? record.to : "";
	if (!HEX_COLOR.test(from) || !HEX_COLOR.test(to)) return null;
	return Object.freeze({ from, to });
}

// Relative paths only, and only inside the branding dir: traversal
// (`../secrets.txt`) and absolute paths are rejected.
function insideDir(dir: string, candidate: string): boolean {
	if (!isNonEmptyText(candidate) || isAbsolute(candidate)) return false;
	const resolved = relative(dir, join(dir, candidate));
	return resolved !== "" && !resolved.startsWith("..") && !isAbsolute(resolved);
}

function readFileInside(dir: string, candidate: string): string | undefined {
	if (!insideDir(dir, candidate)) return undefined;
	try {
		const content = readFileSync(join(dir, candidate), "utf8");
		return content.length > 0 ? content : undefined;
	} catch {
		return undefined;
	}
}

/** The custom logo rows, or undefined when anything about them fails the built-in geometry contract. */
function customLogoRows(dir: string, logo: unknown): string[] | undefined {
	if (typeof logo !== "object" || logo === null || Array.isArray(logo)) return undefined;
	const file = (logo as Record<string, unknown>).asciiFile;
	const content = readFileInside(dir, typeof file === "string" ? file : "");
	if (content === undefined) return undefined;
	const rows = content.replace(/\r\n?/g, "\n").split("\n");
	while (rows.length > 0 && rows[rows.length - 1] === "") rows.pop();
	if (rows.length === 0 || rows.length !== BUILT_IN_LOGO_ROWS) return undefined;
	if (rows.some((row) => row.length > BUILT_IN_LOGO_MAX_WIDTH)) return undefined;
	return rows;
}

function customMarkAscii(dir: string, logo: unknown): string[] | undefined {
	if (typeof logo !== "object" || logo === null || Array.isArray(logo)) return undefined;
	const file = (logo as Record<string, unknown>).markAsciiFile;
	const content = readFileInside(dir, typeof file === "string" ? file : "");
	if (content === undefined) return undefined;
	const rows = content.replace(/\r\n?/g, "\n").split("\n");
	while (rows.length > 0 && rows[rows.length - 1] === "") rows.pop();
	if (rows.length === 0 || rows.length > 30) return undefined;
	if (rows.some((row) => row.length > 60)) return undefined;
	return rows;
}

function resolveBrandingDir(env: NodeJS.ProcessEnv): string {
	// An absolute override wins outright, even when it has no branding.json
	// (missing file => defaults). A relative value is ignored, not resolved
	// against the changing cwd.
	const override = env[BRANDING_DIR_ENV]?.trim();
	if (override && isAbsolute(override)) return override;
	// The shipped fork-local defaults (module-relative to this lib file); when
	// packaged without them, the fork's config home copy, if any, applies.
	const repo = fileURLToPath(new URL("../branding", import.meta.url));
	if (existsSync(join(repo, "branding.json"))) return repo;
	const configHome = join(gentlePiConfigHome(env), "branding");
	if (existsSync(join(configHome, "branding.json"))) return configHome;
	return repo;
}

/**
 * The fork-local branding. Reads `branding.json` (and its assets) fresh on
 * every call, so edits land on the next render without a restart. Any absent,
 * unreadable or malformed piece falls back to its default; the loader never
 * throws. Override the directory with an absolute `GENTLE_SHELL_BRANDING_DIR`
 * (tests and forks use this to point at their own copy).
 */
export function getBranding(env: NodeJS.ProcessEnv = process.env): Branding {
	const dir = resolveBrandingDir(env);
	const path = join(dir, "branding.json");
	if (!existsSync(path)) return DEFAULT_BRANDING_FROZEN;
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return DEFAULT_BRANDING_FROZEN;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return DEFAULT_BRANDING_FROZEN;
	const record = value as Record<string, unknown>;
	const logo = customLogoRows(dir, record.logo);
	const markFile = typeof record.logo === "object" && record.logo !== null && !Array.isArray(record.logo)
		? (record.logo as Record<string, unknown>).mark : undefined;
	return Object.freeze({
		name: isNonEmptyText(record.name) ? record.name : DEFAULT_BRANDING_NAME,
		glyph: isNonEmptyText(record.glyph) ? record.glyph : DEFAULT_BRANDING_GLYPH,
		headerColor: typeof record.headerColor === "string" && HEX_COLOR.test(record.headerColor) ? record.headerColor : "",
		gradient: parseGradient(record.gradient),
		logoGradient: parseGradient(record.logoGradient),
		logo: logo ?? [...BUILT_IN_LOGO],
		mark: typeof markFile === "string" ? readFileInside(dir, markFile) ?? "" : "",
		markAscii: customMarkAscii(dir, record.logo) ?? [],
	});
}

/** A raw truecolor foreground for the fork's brand color, outside the theme's role palette. */
export function paintHex(hex: string, text: string): string {
	const red = parseInt(hex.slice(1, 3), 16);
	const green = parseInt(hex.slice(3, 5), 16);
	const blue = parseInt(hex.slice(5, 7), 16);
	return `\x1b[38;2;${red};${green};${blue}m${text}\x1b[39m`;
}

function hexRgb(hex: string): [number, number, number] {
	return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

/** The gradient's truecolor foreground at position `t` (0 = `from`, 1 = `to`; clamped) around one character. */
export function paintGradientAt(from: string, to: string, t: number, char: string): string {
	const [fromRed, fromGreen, fromBlue] = hexRgb(from);
	const [toRed, toGreen, toBlue] = hexRgb(to);
	const position = Math.min(1, Math.max(0, t));
	const mix = (a: number, b: number) => Math.round(a + (b - a) * position);
	return `\x1b[38;2;${mix(fromRed, toRed)};${mix(fromGreen, toGreen)};${mix(fromBlue, toBlue)}m${char}\x1b[39m`;
}

/**
 * The brand gradient across a text: every visible character interpolates RGB
 * linearly from `from` to `to` across the string's character positions (spaces
 * stay plain), each reset to the default foreground.
 */
export function paintGradient(from: string, to: string, text: string): string {
	const chars = Array.from(text);
	const span = Math.max(1, chars.length - 1);
	return chars.map((char, index) => char === " " ? char : paintGradientAt(from, to, index / span, char)).join("");
}

/** The brand's foreground: the fork's gradient when set, else its `headerColor`, else the given theme role. */
export function brandForeground(branding: Branding, role: string, text: string, fg: (color: string, text: string) => string): string {
	if (branding.gradient) return paintGradient(branding.gradient.from, branding.gradient.to, text);
	return branding.headerColor ? paintHex(branding.headerColor, text) : fg(role, text);
}

/** The compact bar's brand segment: glyph + space + name; the default name keeps today's lowercase label. */
export function shellBarBrand(branding: Branding = getBranding()): string {
	return `${branding.glyph} ${branding.name === DEFAULT_BRANDING_NAME ? "gentle shell" : branding.name}`;
}

/** The header/title-row brand: glyph + space + name. */
export function headerBrand(branding: Branding = getBranding()): string {
	return `${branding.glyph} ${branding.name}`;
}
