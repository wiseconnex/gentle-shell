import { visibleWidth } from "@earendil-works/pi-tui";
import { brandForeground, getBranding, type Branding } from "./branding.ts";
import type { ShellBarTheme } from "./shell-bar.ts";

export function renderSidebarBanner(theme: ShellBarTheme, width: number, branding: Branding = getBranding()): string[] {
	const label = `${branding.glyph} ${branding.name} ${branding.glyph}`;
	const space = width - visibleWidth(label);
	if (space < 0) return [];
	// Gentleman's accent is pink; card titles use a separate champagne role.
	// The fork's headerColor, when set, paints only the brand glyphs with a raw
	// truecolor foreground; a gradient instead paints the whole label through
	// brandForeground; unset, every byte is today's theme-painted label.
	const paint = (text: string) => brandForeground(branding, "accent", text, (color, painted) => theme.fg(color, painted));
	const title = branding.gradient
		? paint(label)
		: paint(branding.glyph) + " " + theme.fg("text", branding.name) + " " + paint(branding.glyph);
	return [" ".repeat(Math.floor(space / 2)) + title + " ".repeat(Math.ceil(space / 2))];
}
