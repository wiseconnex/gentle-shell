/**
 * Pi oneshot launcher: the cross-runtime fallback step. When an external
 * agent's fallback chain names a Pi-provider model (nan, openai-codex,
 * openrouter, nvidia — see selector.ts PI_PROVIDER_PREFIXES), the task is
 * re-run from the start on the Pi CLI itself instead of a harness CLI.
 *
 * Mirrors launchers.ts runExternal: prompt on stdin, argv keeps only flags,
 * timeout kills (SIGTERM then SIGKILL), stdout capped, stderr appended, and
 * the same DispatchResult shape — so the retry-down-chain loop in index.ts
 * works unchanged.
 */
import { spawn } from "node:child_process";
import { MAX_OUTPUT_BYTES, renderPrompt, type RunOpts } from "./launchers.ts";
import type { AgentDef, DispatchResult } from "./types.ts";

export interface RunPiOneshotOpts extends Omit<RunOpts, "agent"> {
  agent: RunOpts["agent"];
  /**
   * Full Pi model string for this step, e.g. "nan/glm5.4" or
   * "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free" (provider/id[:thinking]).
   */
  model: string;
}

/**
 * Binary resolution: explicit env override first (GENTLE_PI_AGENTS_PI, then
 * PI_BIN), else `pi` from PATH. Resolved at spawn time, so tests can point it
 * at a stub without touching PATH.
 */
export function piBinary(): string {
  return process.env.GENTLE_PI_AGENTS_PI ?? process.env.PI_BIN ?? "pi";
}

/** Thinking levels pi's --thinking flag accepts (verified against `pi --help`). */
const PI_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * The model string's trailing ":<thinking>" suffix — only when the value after
 * the colon is a level pi accepts. A non-thinking tag (e.g. ":free") is not a
 * thinking suffix and leaves the agent's own effort in effect.
 */
function modelThinkingSuffix(model: string): string | undefined {
  const colon = model.lastIndexOf(":");
  if (colon === -1) return undefined;
  const value = model.slice(colon + 1);
  return PI_THINKING_LEVELS.has(value) ? value : undefined;
}

/**
 * Map the agent's effort onto the spawned pi CLI: the model string's own
 * ":<thinking>" suffix wins over agent.effort, and an effort outside pi's
 * level set is never forwarded (other launchers accept different effort
 * vocabularies; pi would reject them). Otherwise returns ["--thinking", level].
 */
export function piThinkingArgs(agent: AgentDef, model: string): string[] {
  if (modelThinkingSuffix(model)) return [];
  if (agent.effort && PI_THINKING_LEVELS.has(agent.effort)) return ["--thinking", agent.effort];
  return [];
}

/**
 * Built-in tool names verified against pi 1.10.0 (`pi --help`, docs/settings.md:
 * "Available built-in tools are read, bash, powershell, edit, write, grep, find,
 * and ls"). The sandbox posture maps onto the spawning CLI's own sandbox:
 * read-only agents get the discovery tools only; workspace agents additionally
 * get the mutation tools.
 */
const PI_TOOLS_READ_ONLY = "read,grep,find,ls";
const PI_TOOLS_WORKSPACE = "read,grep,find,ls,edit,write,bash";

/**
 * Map the agent's sandbox posture onto pi's --tools allowlist. An absent or
 * unknown posture leaves the default tool selection in effect (no --tools).
 */
export function piToolsArgs(sandbox: AgentDef["sandbox"] | undefined): string[] {
  if (sandbox === "read-only") return ["--tools", PI_TOOLS_READ_ONLY];
  if (sandbox === "workspace" || sandbox === "workspace-direct") {
    return ["--tools", PI_TOOLS_WORKSPACE];
  }
  return [];
}

export async function runPiOneshot(opts: RunPiOneshotOpts): Promise<DispatchResult> {
  const { agent, model, cwd, timeoutSeconds, signal } = opts;
  const command = piBinary();
  const args = [
    "-p", // non-interactive: process the prompt and exit (no TUI)
    "--model", model,
    // The agent's role definition as the system prompt (appended to Pi's
    // default coding prompt); the task itself goes on stdin.
    "--append-system-prompt", agent.systemPrompt,
    "--no-session", // ephemeral fallback step: no session file
    // No extension discovery: prevents recursion into external-subagent and
    // other user extensions; the built-in core tools stay available.
    "--no-extensions",
    // No MCP servers either: --tools keeps MCP tools callable otherwise, and a
    // fallback step has no business reaching fleet MCP servers.
    "--no-mcp",
    ...piToolsArgs(agent.sandbox),
    ...piThinkingArgs(agent, model),
  ];

  return new Promise<DispatchResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const proc = spawn(command, args, {
      cwd,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });
    // A child that exits before reading stdin (unknown model, auth errors)
    // must not surface an unhandled EPIPE on our write.
    proc.stdin.on("error", () => {});
    proc.stdin.write(renderPrompt(agent, opts.task));
    proc.stdin.end();

    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGTERM");
      setTimeout(() => proc.kill("SIGKILL"), 5_000);
    }, timeoutSeconds * 1_000);

    const abort = () => {
      proc.kill("SIGTERM");
    };
    signal?.addEventListener("abort", abort, { once: true });

    const append = (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString("utf8");
        if (stdout.length >= MAX_OUTPUT_BYTES) {
          stdout = stdout.slice(0, MAX_OUTPUT_BYTES);
          truncated = true;
        }
      }
    };
    proc.stdout.on("data", append);
    proc.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      let output = stdout;
      if (stderr.trim()) output += (output ? "\n" : "") + `--- stderr ---\n${stderr.trim()}`;
      if (timedOut) output += `\n--- timed out after ${timeoutSeconds}s (SIGTERM) ---`;
      if (truncated) output += `\n--- output truncated at ${MAX_OUTPUT_BYTES} bytes ---`;
      resolve({
        agent: agent.name,
        runtime: "pi",
        launcher: "pi",
        exitCode,
        output: output.trim() || "(no output)",
        truncated,
        timedOut,
      });
    };

    proc.on("close", finish);
    proc.on("error", (err) => {
      stderr += `spawn failed: ${err.message}`;
      stdout = "";
      finish(null);
    });
  });
}
