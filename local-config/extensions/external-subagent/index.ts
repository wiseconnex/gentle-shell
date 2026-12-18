/**
 * external-subagent — user-owned extension for Pi
 *
 * Dispatches agent definitions (Markdown files in the agents dir) either to
 * Pi's native subagent path or to external agent CLIs (claude-code, codex,
 * herdr), based on optional frontmatter fields:
 *
 *   runtime: pi (default) | external
 *   launcher: claude-code | codex | herdr   (required when runtime: external)
 *   model: <model id for the external CLI>
 *   effort: <launcher-specific reasoning effort>
 *   sandbox: read-only (default) | workspace | workspace-direct
 *            (workspace isolates in a git worktree; workspace-direct writes
 *            in the working tree; the dispatch's `worktree` flag overrides
 *            the default per call)
 *   timeout: <seconds>
 *
 * Pi remains the orchestrator: this tool only launches, captures exit codes
 * and output, and returns structured results. It never silently falls back to
 * the pi runtime when a launcher is missing — it fails explicitly.
 *
 * Update-proof: lives in ~/.pi/agent/extensions/ (user dir), which gentle-shell
 * updates do not overwrite. The /gentle:agents selector patch is kept minimal
 * and re-appliable (see selector-integration.md in this directory).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { getExternalAgentDir } from "./agents.ts";
import { runExternal } from "./launchers.ts";
import { runPiOneshot } from "./pi-oneshot.ts";
import { runMission } from "./missions.ts";
import { detectBackend, type MissionBackend } from "./backends.ts";
import { runtimeOverride, profileFallbackChain, modelCandidates, resolveHarnessCandidates, agentRoutingOverride } from "./selector.ts";
import {
  checkDiffSurfaces,
  createWorktree,
  isGitRepo,
  type WorktreeInfo,
} from "./worktree.ts";
import {
  checkRoutingRules,
  type AgentDef,
  type DispatchParams,
  type DispatchResult,
} from "./types.ts";

const TIMEOUT_DEFAULT_SECONDS = 1800;

export function loadAgents(dir: string): AgentDef[] {
  if (!fs.existsSync(dir)) return [];
  const out: AgentDef[] = [];
  skipped.length = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".md")) continue;
    const filePath = path.join(dir, name);
    const raw = fs.readFileSync(filePath, "utf8");
    if (!/^---\r?\n/.test(raw)) {
      skipped.push(name);
      continue;
    }
    let fm: Record<string, unknown>;
    let body: string;
    try {
      const parsed = parseFrontmatter(raw) as { frontmatter?: Record<string, unknown>; body?: string };
      fm = (parsed.frontmatter ?? {}) as Record<string, unknown>;
      body = parsed.body ?? "";
      } catch {
      skipped.push(name);
      continue;
    }
    const defName = typeof fm.name === "string" ? fm.name : name.replace(/\.md$/, "");
    // Builtin/provider roles have no model line in their .md: the profile's
    // materialized routing fills the gap.
    const routing = agentRoutingOverride(defName);
    const def: AgentDef = {
      name: defName,
      description: typeof fm.description === "string" ? fm.description : "",
      runtime: fm.runtime === "external" ? "external" : "pi",
      launcher: typeof fm.launcher === "string" ? fm.launcher : undefined,
      model: typeof fm.model === "string" ? fm.model : routing?.model,
      effort: typeof fm.effort === "string" ? fm.effort : routing?.effort,
      fallbacks: typeof fm.fallbacks === "string"
        ? fm.fallbacks.split(",").map((s) => s.trim()).filter(Boolean)
        : Array.isArray(fm.fallbacks)
          ? (fm.fallbacks as unknown[]).filter((x): x is string => typeof x === "string")
          : undefined,
      sandbox: fm.sandbox === "workspace" ? "workspace" : fm.sandbox === "workspace-direct" ? "workspace-direct" : "read-only",
      timeoutSeconds: typeof fm.timeout === "number" ? fm.timeout : undefined,
      dispatchMode: fm.dispatch === "oneshot" ? "oneshot" : "mission",
      systemPrompt: body.trim(),
      filePath,
    };
    // Precedence: the /gentle:agents selector (subagents.json runtime section)
    // wins over the frontmatter — same layering as model_profiles. Only an
    // explicit selector entry overrides; an absent entry lets frontmatter
    // decide.
    const selected = runtimeOverride(def.name);
    if (selected?.kind === "external" && selected.launcher) {
      def.runtime = "external";
      def.launcher = selected.launcher;
    } else if (selected?.kind === "pi") {
      def.runtime = "pi";
    }
    out.push(def);
  }
  return out;
}

/** Files that failed frontmatter parsing during the last loadAgents call. */
const skipped: string[] = [];
export function getLoadSkips(): string[] {
  return [...skipped];
}

function findAgent(agents: AgentDef[], name: string): AgentDef | undefined {
  return agents.find((a) => a.name === name);
}

export default function externalSubagent(pi: ExtensionAPI) {
  pi.registerTool({
    name: "external_agent_run",
    label: "External Agent Run",
    description: [
      "Dispatch an agent definition by name. Routing is decided by the agent's frontmatter:",
      "runtime: pi delegates to the native subagent path; runtime: external launches an",
      "external agent CLI (launcher: claude-code | codex | herdr) with the agent's system",
      "prompt and returns { agent, runtime, exit_code, output, truncated }. Pi stays the",
      "orchestrator and verifies externally produced work.",
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Agent name (the .md definition in the agents dir)" },
        task: { type: "string", description: "What the agent must do, self-contained" },
        cwd: { type: "string", description: "Working directory for the agent process" },
        worktree: {
          type: "boolean",
          description:
            "Isolate this dispatch in a git worktree (true) or run in the working tree as is (false). " +
            "Absent = the agent's sandbox default (workspace isolates, workspace-direct does not). Ignored for read-only agents.",
        },
      },
      required: ["agent", "task"],
    } as never,

    async execute(_toolCallId, params: unknown, signal, _onUpdate, ctx) {
      const p = params as DispatchParams;
      const agents = loadAgents(getExternalAgentDir(ctx?.cwd));
      const agent = findAgent(agents, p.agent);
      const available = agents.map((a) => a.name).join(", ") || "none";
      const skips = getLoadSkips();

      if (!agent) {
        const skippedNote = skips.length ? ` (skipped unparseable: ${skips.join(", ")})` : "";
        return textResult(`Unknown agent: "${p.agent}". Available agents: ${available}.${skippedNote}`, true);
      }

      // Routing rule violations are advisory hard errors: they protect the
      // audit chain (model independence) and the plan-then-implement order.
      const violations = checkRoutingRules(agent, p, agents);
      if (violations.length > 0) {
        return textResult(`Routing rules rejected this dispatch:\n- ${violations.join("\n- ")}`, true);
      }

      if (agent.runtime === "pi") {
        return textResult(
          `Agent "${agent.name}" is runtime: pi — dispatch it through the native subagent path (subagent_run / built-in subagent tool), not external_agent_run.`,
          false,
        );
      }

      const runDir = p.cwd ?? ctx?.cwd ?? process.cwd();

      // T3b: mission dispatch needs a herdr transport (terminal TUI or
      // desktop), detected once from the environment BEFORE any side effect —
      // an unusable environment must not leave a worktree behind.
      // HC_TERMINAL_ID selects the desktop backend (stale HERDR_* ignored);
      // HERDR_ENV=1 + HERDR_PANE_ID selects the terminal TUI. Oneshot runs
      // are transport-independent and unaffected.
      let missionBackend: MissionBackend | undefined;
      if (agent.dispatchMode !== "oneshot") {
        try {
          missionBackend = detectBackend();
        } catch (error) {
          return textResult(
            `Mission dispatch for "${agent.name}" failed: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      }

      // T5: isolation decision. sandbox sets the default (workspace = isolated
      // git worktree + post-hoc diff-surface check; workspace-direct = the
      // working tree as is); the orchestrator may override it per dispatch
      // with `worktree: true|false`. Surfaces come from the task's
      // '## Allowed edit surfaces' block; empty block = no writes allowed in
      // an isolated dispatch (a direct dispatch cannot be diff-verified
      // against a clean base, so its surfaces are reported but not enforced).
      const writesAllowed = agent.sandbox !== "read-only";
      const isolate = writesAllowed && (p.worktree ?? agent.sandbox === "workspace");
      let worktreeInfo: WorktreeInfo | undefined;
      let dispatchDir = runDir;
      let allowedSurfaces: string[] = [];
      if (writesAllowed) allowedSurfaces = parseAllowedSurfaces(p.task);
      if (isolate) {
        if (!isGitRepo(runDir)) {
          return textResult(
            `Agent "${agent.name}" was dispatched isolated (worktree) but "${runDir}" is not a git repository. External writers require a repo for worktree isolation and diff verification.`,
            true,
          );
        }
        worktreeInfo = createWorktree(runDir, agent.name);
        dispatchDir = worktreeInfo.root;
      }

      // External fallback chain: row model, then frontmatter `fallbacks:`,
      // then the profile's fallback chain (the panel's `f` on the row). Only
      // models the harness catalog knows are candidates; with no catalog the
      // declared order stands. Oneshot retries down the chain on failure;
      // mission (non-blocking submit) picks the first catalog-valid candidate.
      const { harnessModels } = await import("./harnesses.ts");
      const kind = agent.launcher === "claude-code" ? "claude" : agent.launcher ?? "claude";
      const declared = modelCandidates(agent.model, agent.fallbacks, profileFallbackChain(agent.name));
      // Each declared step is a candidate; "harness/model" (e.g. agy/gemini-4-neon-high)
      // selects another installed harness, so a same-tier fallback can cross quotas.
      const candidates = resolveHarnessCandidates(declared, kind, (k) => harnessModels(k).models);
      if (declared.length > 0 && candidates.length === 0) {
        return textResult(
          `Model/harness mismatch: none of [${declared.join(", ")}] is in its harness catalog. Fix it in /gentle:profiles (the harness card lists valid models).`,
          true,
        );
      }
      const fallbackNotes: string[] = [];
      if (declared.length > candidates.length) {
        const validDeclared = new Set(candidates.map((c) => c.declared));
        fallbackNotes.push(`skipped (unknown to its harness catalog): ${declared.filter((m) => !validDeclared.has(m)).join(", ")}`);
      }

      // Dispatch: mission mode (default, the user's proven practice) opens a
      // per-agent tab in the project's Herdr workspace and prompts there;
      // oneshot is a headless fallback for quick canaries.
      let result: DispatchResult | undefined;
      let usedModel: string | undefined;
      let usedKind = kind;
      if (agent.dispatchMode === "oneshot") {
        const tried: string[] = [];
        const list = candidates.length > 0 ? candidates : [undefined];
        for (const candidate of list) {
          tried.push(candidate ? candidate.declared : "(default)");
          // T3a: a Pi-provider step (kind "pi", full provider/model string)
          // re-runs the task from the start on the Pi CLI itself; every other
          // step is a harness CLI dispatch as before. Same result shape, so
          // the retry-down-chain loop below is unchanged.
          result = candidate?.kind === "pi"
            ? await runPiOneshot({
                agent,
                model: candidate.model,
                task: p.task,
                cwd: dispatchDir,
                timeoutSeconds: agent.timeoutSeconds ?? TIMEOUT_DEFAULT_SECONDS,
                signal,
              })
            : await runExternal({
                agent: { ...agent, launcher: candidate?.kind ?? kind, model: candidate?.model },
                task: p.task,
                cwd: dispatchDir,
                timeoutSeconds: agent.timeoutSeconds ?? TIMEOUT_DEFAULT_SECONDS,
                signal,
              });
          usedModel = candidate?.model;
          usedKind = candidate?.kind ?? kind;
          if (result.exitCode === 0 && !result.timedOut) break;
        }
        if (tried.length > 1) fallbackNotes.push(`tried: ${tried.join(" → ")}`);
      } else {
        // Mission mode stays harness-only: a Herdr tab has no headless pi
        // path, so Pi-provider steps are oneshot fallbacks. Skip them and
        // take the first harness candidate, as before T3a.
        const chosen = candidates.find((c) => c.kind !== "pi");
        usedModel = chosen?.model;
        usedKind = chosen?.kind ?? kind;
        result = await runMission({
          agent: { ...agent, launcher: usedKind, model: usedModel },
          task: p.task,
          cwd: dispatchDir,
          timeoutMs: (agent.timeoutSeconds ?? TIMEOUT_DEFAULT_SECONDS) * 1_000,
          signal,
          backend: missionBackend,
        });
      }
      result ??= {
        agent: agent.name,
        runtime: "external",
        launcher: agent.launcher ?? "herdr",
        exitCode: null,
        output: "no dispatch attempted",
        truncated: false,
        timedOut: false,
      };

      const lines = [
        `agent: ${result.agent}`,
        // T3a: the winning step may itself be the Pi runtime (pi fallback),
        // so report the result's runtime instead of hardcoding "external".
        `runtime: ${result.runtime}${result.launcher ? ` (${result.launcher})` : ""}`,
        // Pi candidates carry the full provider/model string already.
        `model: ${usedModel ? (usedKind === "pi" || usedKind === kind ? usedModel : `${usedKind}/${usedModel}`) : "(default)"}`,
        ...fallbackNotes,
        `exit_code: ${result.exitCode}`,
        `timed_out: ${result.timedOut}`,
        `truncated: ${result.truncated}`,
      ];
      if (worktreeInfo) {
        lines.push(`worktree: ${worktreeInfo.root} (branch ${worktreeInfo.branch})`);
      } else if (writesAllowed) {
        lines.push(`isolation: direct (${runDir}) — surfaces not enforced (no clean base to diff)`);
        if (allowedSurfaces.length > 0) lines.push(`declared_surfaces: ${allowedSurfaces.join(", ")}`);
      }

      let isError = result.exitCode !== 0 || result.timedOut;
      if (worktreeInfo) {
        const check = checkDiffSurfaces(dispatchDir, dispatchDir, allowedSurfaces);
        lines.push(`diff_surfaces_ok: ${check.ok}`);
        lines.push(`changed_files: ${check.changedFiles.join(", ") || "(none)"}`);
        lines.push("", check.diffSummary);
        if (!check.ok) {
          isError = true;
          lines.push(
            "",
            `VERDICT: partial — diff outside allowed edit surfaces (never accepted as complete):\n- ${check.violations.join("\n- ")}`,
          );
        }
      }
      lines.push("", result.output);
      return textResult(lines.join("\n"), isError);
    },
  });

  // Surface launch failures as runtime errors (tool results cannot set error
  // state directly; same pattern as the official subagent example).
  pi.on("tool_result", (event) => {
    if (event.toolName !== "external_agent_run") return;
    const details = event.details as { isError?: boolean } | undefined;
    if (details?.isError) return { isError: true };
  });
}

/** Extract '## Allowed edit surfaces' list items from a task brief. */
function parseAllowedSurfaces(task: string): string[] {
  const section = /##\s*Allowed edit surfaces\s*\n([\s\S]*?)(?:\n##\s|$)/i.exec(task);
  if (!section) return [];
  return section[1]
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[-*]\s/.test(l))
    .map((l) => l.replace(/^[-*]\s+/, "").trim())
    .filter(Boolean);
}

function textResult(text: string, isError: boolean) {
  return {
    content: [{ type: "text" as const, text }],
    details: { isError },
    isError,
  };
}
