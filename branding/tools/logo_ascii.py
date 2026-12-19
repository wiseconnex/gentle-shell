#!/usr/bin/env python3
"""Render a wordmark SVG to the 11-row braille logo used by the TUI startup banner.

Fork-local tooling (gentle-shell/branding/README.md): the startup banner needs
exactly 11 rows of at most 120 braille characters (each cell is a 2x4 dot
matrix, so 120 cols x 11 rows = 240x44 dots). The SVG is rendered to the full
240-dot width at its own aspect ratio and top-aligned; rows past the artwork
are a single space, matching the shipped file.

Usage: python3 branding/tools/logo_ascii.py <source.svg> <out.txt>
Requires: rsvg-convert, ImageMagick (magick or convert).
"""
import subprocess, sys, tempfile, os, shutil

W_COLS, H_ROWS = 120, 11
DOT_W, DOT_H = W_COLS * 2, H_ROWS * 4
BRAILLE_BITS = [(0, 0, 0x01), (0, 1, 0x02), (0, 2, 0x04), (0, 3, 0x40),
                (1, 0, 0x08), (1, 1, 0x10), (1, 2, 0x20), (1, 3, 0x80)]

def main():
    src, out = sys.argv[1], sys.argv[2]
    magick = shutil.which("magick") or shutil.which("convert")
    if not shutil.which("rsvg-convert") or not magick:
        sys.exit("rsvg-convert and ImageMagick are required")
    with tempfile.TemporaryDirectory() as d:
        svg_png = os.path.join(d, "logo.png")
        subprocess.run(["rsvg-convert", "-w", str(DOT_W * 4), src, "-o", svg_png], check=True)
        pgm = subprocess.run([magick, svg_png, "-background", "white", "-alpha", "remove", "-alpha", "off",
                              "-colorspace", "gray", "-resize", f"{DOT_W}x{DOT_H}", "-depth", "8", "pgm:-"],
                             check=True, capture_output=True).stdout
        parts = pgm.split(b"\n", 3)
        assert parts[0] == b"P5", parts[0]
        w, h = map(int, parts[1].split())
        pixels = parts[3]
    rows = []
    for row in range(H_ROWS):
        line = []
        for col in range(W_COLS):
            bits = 0
            for dx, dy, bit in BRAILLE_BITS:
                x = col * 2 + dx
                y = row * 4 + dy
                if x < w and y < h and pixels[y * w + x] < 128:
                    bits |= bit
            line.append(chr(0x2800 + bits))
        rows.append("".join(line) if any(c != chr(0x2800) for c in line) else " ")
    with open(out, "w") as f:
        f.write("\n".join(rows) + "\n")
    print(f"wrote {out}: " + ", ".join(str(len(r)) for r in rows))

main()
