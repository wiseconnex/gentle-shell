// GENERATED from branding/branding.json (the fork-local branding section) —
// edit branding.json plus the assets, then regenerate this file by hand or with
// the fork's sync step, and refresh the installed mods with
// `gentle-shell desktop --refresh` (the installed copy under
// ~/.config/herdr-app/mods/gentle-sidebar is a plain copy).
//
// Fields:
//   name         the brand row's product name.
//   headerColor  "" keeps the theme accent; a #rrggbb hex paints the brand mark
//                (the brand text keeps the theme's text color).
//   markSvg      "" keeps the shipped mark (icons/mark.svg); otherwise the
//                app-root path of the fork's mark svg. gpui-kit's svg() only
//                resolves app-root paths, so the fork's mark file must live at
//                mods/gentle-sidebar/icons/brand.svg (it installs with the mod).
export const BRANDING = { name: "Wise Code", headerColor: "#e2c187", markSvg: "mods/gentle-sidebar/icons/brand.svg" };
