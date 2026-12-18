/** Tiny glob matcher (subset: *, **, and literal segments) — no dependency. */

export function minimatch(file: string, pattern: string): boolean {
  return matchSegments(file.split("/"), pattern.replace(/^\.\//, "").split("/"));
}

function matchSegments(file: string[], pattern: string[]): boolean {
  if (pattern.length === 0) return file.length === 0;
  if (pattern[0] === "**") {
    // ** matches zero or more segments
    for (let i = 0; i <= file.length; i++) {
      if (matchSegments(file.slice(i), pattern.slice(1))) return true;
    }
    return false;
  }
  if (file.length === 0) return false;
  if (!matchSegment(file[0], pattern[0])) return false;
  return matchSegments(file.slice(1), pattern.slice(1));
}

function matchSegment(fileSeg: string, patSeg: string): boolean {
  // Single-segment wildcard: * within a segment
  const regex = new RegExp(
    "^" + patSeg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*") + "$",
  );
  return regex.test(fileSeg);
}
