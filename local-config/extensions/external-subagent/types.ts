/** Shared types for the external-subagent extension. */

export type Runtime = "pi" | "external";
/** Any herdr agent kind (22 CLIs); validated against the installed machine at dispatch. */
export type Launcher = string;
export type Sandbox = "read-only" | "workspace" | "workspace-direct";

export interface AgentDef {
  name: string;
  description: string;
  runtime: Runtime;
  launcher?: Launcher;
  model?: string;
  effort?: string;
  sandbox: Sandbox;
  /** External runtimes: fallback model ids of this harness, tried after `model`. */
  fallbacks?: string[];
  timeoutSeconds?: number;
  dispatchMode?: "mission" | "oneshot";
  systemPrompt: string;
  filePath: string;
}

export interface DispatchParams {
  agent: string;
  task: string;
  cwd?: string;
  /**
   * Per-dispatch isolation choice, decided by the orchestrator:
   * true = isolated git worktree, false = the working tree as is.
   * Absent = the agent's sandbox default (workspace isolates,
   * workspace-direct does not). Ignored for read-only agents.
   */
  worktree?: boolean;
}

export interface DispatchResult {
  agent: string;
  runtime: Runtime;
  launcher?: Launcher;
  exitCode: number | null;
  output: string;
  truncated: boolean;
  timedOut: boolean;
}

/** Roles whose dispatch must serialize after an architect proposal. */
const IMPLEMENTING_HINT = /(implement|edit|fix|write|refactor|add|create|modify|update)\b/i;

/**
 * S6 (model independence) + S7 (serialize architect→worker).
 * Returns human-readable violations; empty array means the dispatch may proceed.
 */
export function checkRoutingRules(
  agent: AgentDef,
  params: DispatchParams,
  agents: AgentDef[],
): string[] {
  const violations: string[] = [];

  const architect = agents.find((a) => a.name === "architect" || /architect/i.test(a.name));
  if (
    architect &&
    architect.name !== agent.name &&
    /review|verify|judge/i.test(agent.name)
  ) {
    const architectFamily = modelFamily(architect.model) ?? launcherFamily(architect.launcher);
    const reviewerFamily = modelFamily(agent.model) ?? launcherFamily(agent.launcher);
    if (architectFamily && architectFamily === reviewerFamily) {
      violations.push(
        `Model independence (S6): agent "${agent.name}" shares model family "${architectFamily}" with the architect "${architect.name}". Choose a different base model family for one of them.`,
      );
    }
  }

  if (
    architect &&
    architect.name !== agent.name &&
    IMPLEMENTING_HINT.test(params.task)
  ) {
    violations.push(
      `Serialize architect first (S7): an architect is defined (${architect.name}); implement/edit/fix tasks may only be dispatched after the architect's proposal is delivered and reconciled. Run the architect on this feature first.`,
    );
  }

  if (agent.runtime === "external" && !agent.launcher) {
    violations.push(
      `Agent "${agent.name}" has runtime: external but no launcher field (claude-code | codex | herdr).`,
    );
  }

  return violations;
}

function modelFamily(model?: string): string | undefined {
  if (!model) return undefined;
  const m = model.toLowerCase();
  if (m.includes("claude") || /^(opus|sonnet|haiku|mythos)/.test(m)) return "claude";
  if (m.includes("gpt") || m.includes("codex") || /^(o[134])/.test(m) || /sol|terra|luna/.test(m)) return "openai";
  if (m.includes("gemini")) return "google";
  if (m.includes("glm") || m.includes("z.ai")) return "zai";
  if (m.includes("grok")) return "xai";
  if (m.includes("kimi") || m.includes("moonshot")) return "moonshot";
  if (m.includes("minimax")) return "minimax";
  if (m.includes("deepseek")) return "deepseek";
  if (m.includes("qwen")) return "qwen";
  return "other";
}

function launcherFamily(launcher?: Launcher | string): string | undefined {
  if (launcher === "claude-code") return "claude";
  if (launcher === "codex") return "openai";
  return undefined;
}
