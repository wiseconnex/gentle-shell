/**
 * External writer/fixer support (T5): dispatches workspace-sandbox agents into
 * an isolated git worktree and verifies afterwards that the produced diff
 * touches only the task's allowed edit surfaces.
 *
 * This replaces Pi's runtime Allowed-edit-surface enforcement (which external
 * CLIs do not have) with post-hoc diff verification: a violation marks the
 * whole dispatch `partial`, never accepted.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { minimatch } from "./minimatch.ts";

export interface WorktreeInfo {
  root: string;
  branch: string;
  created: boolean;
}

export function isGitRepo(dir: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

/**
 * Create an isolated worktree of `repoDir` on a fresh branch, or reuse one
 * already registered for this session/agent pair. The worktree lives under
 * the repo's `.external-agents-worktrees/` directory (gitignored by the caller).
 */
export function createWorktree(repoDir: string, agentName: string): WorktreeInfo {
  const base = path.join(repoDir, ".external-agents-worktrees");
  fs.mkdirSync(base, { recursive: true });
  const worktreeDir = path.join(base, agentName);
  const branch = `external-agents/${agentName}`;

  if (fs.existsSync(worktreeDir)) {
    // Reuse: reset to the repo's current HEAD so each dispatch starts clean.
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
    execFileSync("git", ["-C", worktreeDir, "reset", "--hard", head], { stdio: "ignore" });
    fs.writeFileSync(path.join(worktreeDir, ".external-agents-base"), head + "\n");
    return { root: worktreeDir, branch, created: false };
  }

  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  execFileSync(
    "git",
    ["worktree", "add", "--detach", worktreeDir, head],
    { cwd: repoDir, stdio: "ignore" },
  );
  // Put the worktree on its own branch so the diff surface is unambiguous.
  execFileSync("git", ["-C", worktreeDir, "switch", "-c", branch], { stdio: "ignore" });
  // Record the diff base for checkDiffSurfaces.
  fs.writeFileSync(path.join(worktreeDir, ".external-agents-base"), head + "\n");
  return { root: worktreeDir, branch, created: true };
}

export function removeWorktree(repoDir: string, agentName: string): void {
  const worktreeDir = path.join(repoDir, ".external-agents-worktrees", agentName);
  try {
    execFileSync("git", ["worktree", "remove", "--force", worktreeDir], { cwd: repoDir, stdio: "ignore" });
  } catch {
    // best effort
  }
}

export interface SurfaceCheck {
  ok: boolean;
  violations: string[];
  changedFiles: string[];
  diffSummary: string;
}

/**
 * Verify the worktree diff (vs its merge-base with the default branch) touches
 * only `allowedSurfaces` — repo-relative paths or globs. Empty surfaces means
 * "no writes allowed": any change is a violation.
 */
export function checkDiffSurfaces(
  repoDir: string,
  worktreeDir: string,
  allowedSurfaces: string[],
): SurfaceCheck {
  // Diff base: the commit the worktree was created from (recorded by
  // createWorktree), falling back to the worktree's own starting HEAD.
  const baseFile = path.join(worktreeDir, ".external-agents-base");
  const mergeBase = fs.existsSync(baseFile)
    ? fs.readFileSync(baseFile, "utf8").trim()
    : execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktreeDir, encoding: "utf8" }).trim();

  // Changed files: tracked diff vs base PLUS untracked files (git diff never
  // shows new untracked files, and a missing check would let a writer pass by
  // writing only new files).
  const diffFiles = execFileSync(
    "git", ["diff", "--name-only", mergeBase],
    { cwd: worktreeDir, encoding: "utf8" },
  ).trim();
  const untracked = execFileSync(
    "git", ["ls-files", "--others", "--exclude-standard"],
    { cwd: worktreeDir, encoding: "utf8" },
  ).trim();
  const changedFiles = [
    ...diffFiles.split("\n"),
    ...untracked.split("\n"),
  ]
    .map((f) => f.trim())
    .filter(Boolean)
    .filter((f) => f !== ".external-agents-base")
    // Tooling-owned runtime state (agent-local caches, lock dirs) is not a
    // candidate artifact; it is noise for the surface check, not a violation.
    .filter((f) => !RUNTIME_NOISE_PREFIXES.some((p) => f === p || f.startsWith(p + "/")));
  const stat = execFileSync(
    "git", ["diff", "--stat", mergeBase],
    { cwd: worktreeDir, encoding: "utf8" },
  ).trim();

  if (changedFiles.length === 0) {
    return { ok: true, violations: [], changedFiles: [], diffSummary: "(no changes)" };
  }

  if (allowedSurfaces.length === 0) {
    return {
      ok: false,
      violations: changedFiles.map((f) => `no allowed surfaces declared, but changed: ${f}`),
      changedFiles,
      diffSummary: stat,
    };
  }

  const violations: string[] = [];
  for (const file of changedFiles) {
    const inSurface = allowedSurfaces.some((surface) => {
      if (surface.includes("*")) return minimatch(file, surface);
      return file === surface || file.startsWith(surface.endsWith("/") ? surface : surface + "/");
    });
    if (!inSurface) violations.push(`outside allowed surfaces: ${file}`);
  }

  return { ok: violations.length === 0, violations, changedFiles, diffSummary: stat };
}

/** Agent-tooling runtime state that is never a candidate artifact. */
const RUNTIME_NOISE_PREFIXES = [
  ".atl",           // skill-registry caches
  ".external-agents-base",
];
