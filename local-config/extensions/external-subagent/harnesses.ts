/**
 * Per-harness model catalogs. Sourced where the CLI exposes one (opencode
 * models), curated aliases where it does not (claude, codex), and unknown →
 * empty (the model card then offers only the harness default).
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface HarnessCatalog {
  /** Model ids the harness accepts, or empty when unknown (default-only). */
  models: string[];
  source: "live" | "curated" | "none";
}

const CURATED: Record<string, string[]> = {
  claude: [
    "opus",
    "sonnet",
    "haiku",
    "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-sonnet-4-5",
    "claude-haiku-4-5",
  ],
  codex: [
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.4",
  ],
};

const cache = new Map<string, HarnessCatalog>();

/**
 * Union persistence: an account's live list may be a subset of what the
 * machine has seen under other accounts. The cache keeps the union (the most
 * complete list observed); a shorter live list never shrinks it. Reset by
 * deleting the cache file or via resetHarnessCache.
 */
const unionFile = path.join(os.homedir(), ".pi", "agent", "extensions", "external-subagent", ".harness-models-union.json");

function readUnion(): Map<string, string[]> {
  try {
    const parsed = JSON.parse(fs.readFileSync(unionFile, "utf8")) as Record<string, string[]>;
    return new Map(Object.entries(parsed).map(([k, v]) => [k, Array.isArray(v) ? v : []]));
  } catch {
    return new Map();
  }
}

function writeUnion(union: Map<string, string[]>): void {
  try {
    fs.mkdirSync(path.dirname(unionFile), { recursive: true });
    fs.writeFileSync(unionFile, JSON.stringify(Object.fromEntries(union), null, 2) + "\n", "utf8");
  } catch {
    // Best effort: an unwritable cache degrades to live lists only.
  }
}

export function resetHarnessCache(kind?: string): void {
  if (!kind) {
    cache.clear();
    try { fs.unlinkSync(unionFile); } catch { /* absent is fine */ }
    return;
  }
  cache.delete(kind);
  const union = readUnion();
  union.delete(kind);
  writeUnion(union);
}

export function harnessModels(kind: string): HarnessCatalog {
  const cached = cache.get(kind);
  if (cached) return cached;

  const union = readUnion();
  let result: HarnessCatalog;
  const liveCommands: Record<string, () => string[]> = {
    // opencode: one "provider/Model" per line.
    opencode: () => {
      const out = execFileSync("opencode", ["models"], { encoding: "utf8", timeout: 8_000, stdio: ["ignore", "pipe", "pipe"] });
      return out.split("\n").map((l) => l.trim()).filter((l) => l.includes("/"));
    },
    // agy (Gemini CLI): "id<TAB>Label" per line.
    agy: () => {
      const out = execFileSync("agy", ["models"], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
      return out.split("\n").map((l) => l.trim().split("\t")[0]).filter(Boolean);
    },
  };
  if (liveCommands[kind]) {
    try {
      const live = liveCommands[kind]();
      const previous = union.get(kind) ?? [];
      const unionSet = new Set([...previous, ...live]);
      const models = [...unionSet];
      // Only persist when the live list actually changed the union.
      if (models.length !== previous.length) {
        union.set(kind, models);
        writeUnion(union);
      }
      result = { models, source: "live" };
    } catch {
      // CLI failed (logged-out, offline): fall back to the union seen before.
      const previous = union.get(kind) ?? [];
      result = { models: previous, source: previous.length ? "live" : "none" };
    }
  } else if (CURATED[kind]) {
    result = { models: [...CURATED[kind]], source: "curated" };
  } else {
    result = { models: [], source: "none" };
  }

  cache.set(kind, result);
  return result;
}
