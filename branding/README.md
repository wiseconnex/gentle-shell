# Fork-local branding

This directory is **fork-local**: it is excluded from upstream proposals and PRs.
Upstream (the `gentle-shell` proposal flow) never receives `branding.json`, the
assets or the generated Herdr module — they exist so a fork can rename the
product and restyle its brand without diverging from the shared theme files.

## Fields (`branding.json`)

| Field         | Meaning                                                                                    | Default            |
| ------------- | ------------------------------------------------------------------------------------------ | ------------------ |
| `name`        | The product name shown by the TUI shell bar, sidebar banner, banner fallback and the Herdr brand row. | `"Gentle Shell"` |
| `glyph`       | The brand glyph shown beside the name.                                                     | `"✿"`              |
| `headerColor` | `""` or a `#rrggbb` hex. Set, it paints **only the brand section** (shell bar brand segment and glyph, header/title-row brand, sidebar banner glyphs, Herdr brand mark) with a raw truecolor foreground. Empty, every surface keeps today's theme accent. Themes stay independent: no theme role is added or replaced. | `""` |
| `gradient` | Optional `{ "from": "#rrggbb", "to": "#rrggbb" }`. Set, it paints the brand surfaces as a left-to-right truecolor gradient (each visible character interpolates from `from` to `to`; spaces stay plain) and **overrides `headerColor` for the brand paint**: the shell bar brand segment, the header/title-row brand, the sidebar banner's whole `glyph name glyph` heading, and the startup banner's logo cells (colored horizontally, by column over the logo width). Empty, absent, or a gradient whose endpoints are not valid `#rrggbb` hex falls back to no gradient. | `null` |
| `logoGradient` | Optional `{ "from": "#rrggbb", "to": "#rrggbb" }`. Set, it re-paints **only the startup banner's logo cells** with this pair instead of `gradient`, so a fork can give the wordmark a darker gold than the brand bar/sidebar while the brand surfaces keep `gradient`. Absent or invalid, the logo cells fall back to `gradient`; with both empty they keep today's banner palette. The precedence is `logoGradient` -> `gradient` -> the banner palette, and neither gradient ever reaches the big mark's rose cells. | `null` |
| `logo.asciiFile` | Relative path (inside this directory) to the startup banner's logo rows. The file must have exactly the built-in row count (11) and each row at most the built-in maximum width (120 characters), or the custom logo is ignored and the built-in one is used. | `"assets/logo-ascii.txt"` |
| `logo.mark`   | Relative path (inside this directory) to a mark SVG for the Herdr Desktop brand row; empty keeps the shipped mark. | `""` |

Anything missing, malformed or invalid falls back to the built-in default; the
loader (`lib/branding.ts`, `getBranding()`) never throws. Override the directory
it reads with an absolute `GENTLE_SHELL_BRANDING_DIR`.

The shipped defaults equal today's values byte for byte, so an untouched
`branding.json` renders exactly as before on every surface.

## Where the values are applied

- **TUI shell bar** (`lib/shell-bar.ts`): the compact bar's brand segment
  (`glyph + space + name`; the default name keeps the lowercase
  `✿ gentle shell`) and the header/title-row brand glyph and wordmark.
- **Sidebar banner** (`lib/shell-sidebar-banner.ts`): the centered
  `glyph name glyph` heading and its accent glyphs. With a gradient, the whole
  heading carries the gradient instead of the per-role paint.
- **Startup banner** (`extensions/startup-banner.ts`): the logo rows (the
  row-count/width contract above keeps the responsive layout and span math
  intact). The animated pen is bound to the built-in glyph geometry, so a
  custom logo renders as the completed static ink in the same palette. With a
  gradient, the rendered logo cells carry the gradient (horizontal, by column
  over the logo width) instead of the banner palette; the rest of the banner
  keeps the palette, in both the static and animated paths. `logoGradient`,
  when set, overrides `gradient` for those logo cells only (precedence
  `logoGradient` -> `gradient` -> the banner palette); the big mark's rose
  cells and the rest of the banner keep their palette either way.
- **Herdr Desktop** (`herdr/mods/gentle-sidebar`): the brand row's name, mark
  accent and mark, read from the generated `branding.generated.js`. The
  gradient is TUI-only: Herdr Desktop keeps the mark SVG and the brand text as
  today (`#e2c187` / the mark SVG's own radial gold) — gpui-kit's
  `linear_gradient` is a background API, not a text foreground, so the brand
  text cannot carry the gradient yet.

## Changing the branding

1. Edit `branding.json` and, if needed, the assets in `assets/` (or point
   `logo.asciiFile`/`logo.mark` at new relative paths inside this directory).
1b. The wordmark source is `assets/wise-flow-logo.svg` (the official WiseConnex `WiseFlow-Logo.svg`); regenerate the TUI banner rows with `python3 branding/tools/logo_ascii.py branding/assets/wise-flow-logo.svg branding/assets/logo-ascii.txt` (needs `rsvg-convert` + ImageMagick; output is 11 rows, 120 cols max).
2. For the Herdr Desktop brand row, update
   `herdr/mods/gentle-sidebar/branding.generated.js` from `branding.json`
   (`{ name, headerColor, markSvg }`). If you set `logo.mark`, the mark SVG must
   be reachable from the Herdr application root — place it at
   `herdr/mods/gentle-sidebar/icons/brand.svg`; the generated `markSvg` is the
   app-root path `mods/gentle-sidebar/icons/brand.svg` (gpui-kit's `svg()`
   resolves app-root paths only, so an inline SVG source cannot be rendered).
3. Refresh the **installed** Herdr copy if you use the desktop: the installed
   `~/.config/herdr-app/mods/gentle-sidebar` is a copy, so re-run
   `gentle-shell desktop --refresh` after edits (or run `gentle-shell desktop`
   again — that command installs/refreshes the mods from this package).
4. No restart is required for the TUI: `getBranding()` re-reads the files per
   render, so edits land on the next paint.

## Entrypoints (wise flow)

The fork exposes the TUI command `wise-flow` beside the upstream `gentle-shell` (`bin/wise-flow.mjs`, package `bin` entry). For the installed machine, `gentle-fork-sync` links `~/.local/bin/wise-flow` -> `~/.local/bin/gentle-shell`; GPUI is installed as `wise-flow-desktop` (compat symlink `gentle-shell-gpui`) with `wise-flow-desktop.desktop` and the `wise-flow` icon by `gentle-fork-update`. See `docs/PLAN-wise-flow-entrypoints.md` in the wise-flow workspace.

## Out of scope

The standalone `gentle-shell-gpui` app keeps its compiled wordmark and has no
branding source in this fork; it is intentionally not covered by this section.
