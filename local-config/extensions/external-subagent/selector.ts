/**
 * Runtime selector bridge: the gentle-agents patch calls these two exports.
 * Kept free of Pi ExtensionAPI types so the patch surface stays minimal and
 * the functions are testable standalone.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { harnessModels, resetHarnessCache, type HarnessCatalog } from "./harnesses.ts";

export type { HarnessCatalog };
export { resetHarnessCache };

export interface RuntimeEntry {
  kind: "pi" | "external";
  /** Herdr agent kind (claude, codex, opencode, gemini, cursor, ...). */
  launcher?: string;
}

export type RuntimeSection = Record<string, RuntimeEntry>;

export interface SelectorContext {
  /** Minimal ui surface the patched gentle-agents code already has. */
  select: (title: string, options: string[]) => Promise<string | undefined>;
  notify?: (message: string, level?: string) => void;
}

function agentDir(): string {
  return process.env.PI_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
}

export function subagentsJsonPath(): string {
  return path.join(agentDir(), "subagents.json");
}

export function readRuntimeSection(): RuntimeSection {
  try {
    const raw = JSON.parse(fs.readFileSync(subagentsJsonPath(), "utf8")) as {
      runtime?: RuntimeSection;
    };
    return raw.runtime ?? {};
  } catch {
    return {};
  }
}

/** gentle-ai config home (where the profiles and fallback stores live). */
function gentleAiConfigHome(): string {
  return process.env.GENTLE_AI_CONFIG_HOME ?? path.join(os.homedir(), ".pi", "gentle-ai");
}

/**
 * The fallback chain an external agent carries in profile-fallbacks.json for
 * the active profile (agent key first, then the profile's "*" chain). External
 * dispatches try these harness-catalog models after the row's own model.
 */
export function profileFallbackChain(agentName: string): string[] {
  try {
    const store = gentleAiConfigHome();
    let active = "current";
    try {
      const profiles = JSON.parse(fs.readFileSync(path.join(store, "profiles.json"), "utf8")) as { active?: unknown };
      if (typeof profiles.active === "string" && profiles.active) active = profiles.active;
    } catch { /* fall back to "current" */ }
    const file = JSON.parse(fs.readFileSync(path.join(store, "profile-fallbacks.json"), "utf8")) as {
      profiles?: Record<string, Record<string, Array<{ model?: unknown }>>>;
    };
    const table = file.profiles?.[active] ?? file.profiles?.current ?? {};
    const chain = table[agentName] ?? table["*"] ?? [];
    return chain.map((step) => (typeof step?.model === "string" ? step.model : "")).filter(Boolean);
  } catch {
    return [];
  }
}

/** Ordered, de-duplicated candidates: row model, frontmatter fallbacks, profile chain. */
export function modelCandidates(model: string | undefined, frontmatterFallbacks: string[] | undefined, profileChain: string[]): string[] {
  const out: string[] = [];
  for (const m of [model, ...(frontmatterFallbacks ?? []), ...profileChain]) {
    if (typeof m === "string" && m.trim() && !out.includes(m.trim())) out.push(m.trim());
  }
  return out;
}

/**
 * The model/effort the profile materialized for an agent: subagents.json
 * model_profiles first, then the active profile, then the global routing.
 * Needed for builtin/provider roles whose .md carries no model line.
 */
export function agentRoutingOverride(agentName: string): { model?: string; effort?: string } | undefined {
  try {
    const sub = JSON.parse(fs.readFileSync(subagentsJsonPath(), "utf8")) as {
      model_profiles?: Record<string, { model?: unknown; effort?: unknown }>;
    };
    const mp = sub.model_profiles?.[agentName];
    if (mp && typeof mp.model === "string" && mp.model.trim()) {
      return { model: mp.model.trim(), effort: typeof mp.effort === "string" ? mp.effort : undefined };
    }
  } catch { /* no store yet */ }
  try {
    const store = gentleAiConfigHome();
    const prof = JSON.parse(fs.readFileSync(path.join(store, "profiles.json"), "utf8")) as {
      active?: unknown;
      profiles?: Record<string, Record<string, { model?: unknown; thinking?: unknown }>>;
    };
    const active = typeof prof.active === "string" && prof.active ? prof.active : "current";
    const entry = prof.profiles?.[active]?.[agentName] ?? prof.profiles?.current?.[agentName];
    if (entry && typeof entry.model === "string" && entry.model.trim()) {
      return { model: entry.model.trim(), effort: typeof entry.thinking === "string" ? entry.thinking : undefined };
    }
  } catch { /* no profiles store */ }
  try {
    const models = JSON.parse(fs.readFileSync(path.join(gentleAiConfigHome(), "models.json"), "utf8")) as Record<
      string,
      { model?: unknown; thinking?: unknown }
    >;
    const entry = models?.[agentName];
    if (entry && typeof entry.model === "string" && entry.model.trim()) {
      return { model: entry.model.trim(), effort: typeof entry.thinking === "string" ? entry.thinking : undefined };
    }
  } catch { /* no global routing */ }
  return undefined;
}

/**
 * Parse one declared fallback step into a candidate. "kind/model" selects that
 * harness (claude, agy, codex...); a bare model stays in defaultKind. A step
 * whose prefix is NOT a harness kind but IS a Pi provider prefix (nan,
 * openai-codex, openrouter, nvidia) becomes a Pi candidate: the chain falls
 * back to the Pi runtime itself, re-running the task from the start (see
 * pi-oneshot.ts). Its model string is kept whole ("provider/id[:thinking]").
 */
export interface HarnessCandidate { kind: string; model: string; declared: string; }

/** Pi provider prefixes a fallback chain may carry; these run on the Pi CLI, not a harness. */
const PI_PROVIDER_PREFIXES = new Set(["nan", "openai-codex", "openrouter", "nvidia"]);

export function harnessKindSet(): Set<string> {
  return new Set(HERDR_KIND_BINARIES.map(([kind]) => kind));
}

/** The binary a herdr agent kind launches (pi is the runtime, not a binary).
 * Used by the mission backends to build the agent argv (T3b). */
export function herdrKindBinary(kind: string): string | undefined {
  return HERDR_KIND_BINARIES.find(([k]) => k === kind)?.[1];
}

export function resolveHarnessCandidates(
  declared: string[],
  defaultKind: string,
  catalogFor: (kind: string) => string[],
): HarnessCandidate[] {
  const kinds = harnessKindSet();
  const out: HarnessCandidate[] = [];
  const seen = new Set<string>();
  for (const raw of declared) {
    let kind = defaultKind;
    let model = raw;
    let isPi = false;
    const slash = raw.indexOf("/");
    if (slash > 0) {
      const prefix = raw.slice(0, slash);
      const aliased = prefix === "claude-code" ? "claude" : prefix;
      if (kinds.has(aliased)) { kind = aliased; model = raw.slice(slash + 1); }
      else if (PI_PROVIDER_PREFIXES.has(prefix)) {
        // Pi provider step: keep the full provider/model[:thinking] string and
        // route it to the Pi runtime (pi-oneshot.ts), not a harness CLI.
        kind = "pi";
        isPi = true;
      }
    }
    const catalog = catalogFor(kind);
    // A catalog we know must contain the model; an empty probe is unknown.
    // Pi candidates bypass the catalog check: their models live in Pi's own
    // provider registry, not in any harness catalog.
    if (!isPi && catalog.length > 0 && !catalog.includes(model)) continue;
    const key = `${kind}|${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, model, declared: raw });
  }
  return out;
}

export function writeRuntimeSection(section: RuntimeSection): void {
  const file = subagentsJsonPath();
  let doc: Record<string, unknown> = {};
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    // New file.
  }
  doc.runtime = section;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(doc, null, "\t") + "\n", "utf8");
}

/**
 * The explicit selector override for an agent, or undefined when the section
 * has no entry (frontmatter then decides). Only explicit selections live in
 * the section: absent = frontmatter, never "default to pi".
 */
export function runtimeOverride(agentName: string): RuntimeEntry | undefined {
  const section = readRuntimeSection();
  return section[agentName];
}

/** The resolved runtime for display: override first, else frontmatter, else pi. */
export function runtimeFor(agentName: string): RuntimeEntry {
  return runtimeOverride(agentName) ?? { kind: "pi" };
}

// ---- Bridge for the /gentle:profiles integration (globalThis.__externalSubagentRuntime) ----

export function runtimeOptionList(): string[] {
  return runtimeOptions();
}

export function currentRuntimeLabel(agentName: string): string {
  const entry = runtimeFor(agentName);
  return entry.kind === "external" && entry.launcher ? `external · ${entry.launcher}` : "pi (default)";
}

export function setRuntime(agentName: string, runtime: string): void {
  const section = readRuntimeSection();
  if (runtime === "pi") {
    // An explicit pi choice: deleting the entry would fall back to the
    // frontmatter, which for an external-defined agent is still external.
    section[agentName] = { kind: "pi" };
  } else {
    section[agentName] = { kind: "external", launcher: runtime };
  }
  writeRuntimeSection(section);
}

// Publish the bridge on import so gentle-ai's panel can reach it without imports.
(globalThis as Record<string, unknown>).__externalSubagentRuntime = {
  runtimeOptionList,
  currentRuntimeLabel,
  setRuntime,
  runtimeOverride,
  harnessModels,
  resetHarnessCache,
  profileFallbackChain,
  modelCandidates,
  resolveHarnessCandidates,
  installedHarnesses,
  agentRoutingOverride,
};

const RUNTIME_OPTIONS = [
  "pi (default)",
] as const;

/** Harnesses available on this machine: pi always, then every herdr agent kind whose binary resolves. */
const HERDR_KIND_BINARIES: Array<[string, string]> = [
  ["pi", "pi"], ["claude", "claude"], ["codex", "codex"], ["gemini", "gemini"],
  ["cursor", "cursor"], ["devin", "devin"], ["agy", "agy"], ["cline", "cline"],
  ["omp", "omp"], ["mastracode", "mastracode"], ["opencode", "opencode"],
  ["copilot", "copilot"], ["kimi", "kimi"], ["kiro", "kiro"], ["droid", "droid"],
  ["amp", "amp"], ["grok", "grok"], ["hermes", "hermes"], ["kilo", "kilo"],
  ["qodercli", "qodercli"], ["qwen", "qwen"], ["letta", "letta"], ["maki", "maki"], ["muse", "muse"],
];

export function installedHarnesses(): string[] {
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  const out: string[] = [];
  for (const [kind, bin] of HERDR_KIND_BINARIES) {
    if (kind === "pi") continue; // pi kind = the pi runtime option, not external
    try {
      execFileSync("which", [bin], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      out.push(kind);
    } catch {
      // Not installed on this machine: not offered.
    }
  }
  return out;
}

function runtimeOptions(): string[] {
  return [...RUNTIME_OPTIONS, ...installedHarnesses().map((k) => `external · ${k}`)];
}

/**
 * The one call the /gentle:agents patch adds: show the runtime picker next to
 * the model assignment and persist the choice to subagents.json. Returns the
 * resulting entry (or the existing one when the user cancels).
 */
export async function pickAgentRuntime(
  agentName: string,
  ctx: SelectorContext,
): Promise<RuntimeEntry> {
  const current = runtimeFor(agentName);
  const options = runtimeOptions();
  const answer = await ctx.select(`Runtime for ${agentName}`, options);
  if (!answer) return current; // cancelled: keep the current runtime

  const entry: RuntimeEntry =
    answer === RUNTIME_OPTIONS[0]
      ? { kind: "pi" }
      : { kind: "external", launcher: answer.split("·")[1].trim() };

  const section = readRuntimeSection();
  if (entry.kind === "pi" && !(agentName in section)) return { kind: "pi" };
  section[agentName] = entry;
  // A pi selection for a previously-external agent removes the override.
  if (entry.kind === "pi") delete section[agentName];
  else section[agentName] = entry;
  writeRuntimeSection(section);
  ctx.notify?.(`Runtime for ${agentName}: ${entry.kind}${entry.launcher ? ` (${entry.launcher})` : ""}`);
  return entry;
}
