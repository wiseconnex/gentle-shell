/**
 * External CLI launchers. Each launcher receives the rendered prompt and
 * returns exit code + output. The prompt is always passed on stdin (argv keeps
 * only flags): long prompts never hit argv limits and never appear in process
 * listings. Flags are verified by the canary probe (scripts/canary.sh);
 * unknown-flag errors surface verbatim, never silently degraded.
 */
import { spawn } from "node:child_process";
import type { AgentDef, DispatchResult, Launcher } from "./types.ts";

const MAX_OUTPUT_BYTES = 200_000;

interface RunOpts {
  agent: AgentDef;
  task: string;
  cwd: string;
  timeoutSeconds: number;
  signal?: AbortSignal;
}

/**
 * Orchestrator pane identity: the external agent's callback target. Pi runs
 * inside its own Herdr pane, so HERDR_PANE_ID is the address the agent must
 * prompt when it finishes. Calls never bypass the orchestrator: the human
 * talks only to Pi.
 */
export function orchestratorPaneId(): string | undefined {
  return process.env.HERDR_PANE_ID;
}

export function renderPrompt(agent: AgentDef, task: string): string {
  const rules: string[] = [];
  if (agent.sandbox === "read-only") {
    rules.push(
      "You are running READ-ONLY: report findings and proposals; do not modify files.",
    );
  } else {
    rules.push(
      "You are running with workspace access. Touch only files the task explicitly authorizes; commit nothing unless the task says so.",
    );
  }

  const cb: string[] = [];
  const orchestrator = orchestratorPaneId();
  if (orchestrator) {
    cb.push(
      `# Completion protocol (mandatory)`,
      ``,
      `Herdr state tracking is unreliable; your explicit notification is the source of truth for completion.`,
      `When your turn is COMPLETE — success, failure, or a question you cannot resolve yourself — run exactly:`,
      ``,
      `\`\`\`bash`,
      `herdr agent prompt ${orchestrator} "CALLBACK agent=${agent.name} status=<done|failed|blocked|question> summary=<one line>"`,
      `\`\`\``,
      ``,
      `- Use status=question only when you need a decision or answer from the orchestrator to continue; keep the summary one line.`,
      `- Never notify any other pane, and never message the human directly: all human communication goes through the orchestrator.`,
      `- After sending the callback, keep waiting for your next instruction; do not end your session.`,
    );
  }

  return [
    `# Task`,
    task.trim(),
    ``,
    `# Operating rules`,
    ...rules,
    ...(cb.length ? [``, ...cb] : []),
    ``,
    `# Your role definition`,
    agent.systemPrompt,
  ].join("\n\n");
}

export async function runExternal(opts: RunOpts): Promise<DispatchResult> {
  const { agent, cwd, timeoutSeconds, signal } = opts;
  const prompt = renderPrompt(agent, opts.task);
  const launcher: Launcher = agent.launcher ?? "claude-code";

  const { command, args } = buildInvocation(launcher, agent, prompt);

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
    // A child that exits before reading stdin (quota/auth errors, shims) must
    // not surface an unhandled EPIPE on our write.
    proc.stdin.on("error", () => {});
    proc.stdin.write(prompt);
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
        runtime: "external",
        launcher,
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

function buildInvocation(
  launcher: Launcher,
  agent: AgentDef,
  prompt: string,
): { command: string; args: string[] } {
  // The prompt is always passed on stdin; argv keeps only flags and the
  // launcher name, so long prompts never hit argv limits and are not visible
  // in process listings.
  switch (launcher) {
    case "claude-code": // legacy spelling
    case "claude": {
      const args = ["-p", "--output-format", "text"];
      if (agent.sandbox === "read-only") {
        args.push("--allowedTools", "Read,Grep,Glob");
      } else {
        // Headless has no prompt to approve edits; acceptEdits authorizes file
        // edits while Bash still requires its own permission.
        args.push("--permission-mode", "acceptEdits");
      }
      if (agent.model) args.push("--model", agent.model);
      return { command: "claude", args };
    }
    case "codex": {
      const args = ["exec", "--skip-git-repo-check", "--sandbox", agent.sandbox === "read-only" ? "read-only" : "workspace-write"];
      if (agent.model) args.push("-m", agent.model);
      if (agent.effort) args.push("-c", `model_reasoning_effort="${agent.effort}"`);
      return { command: "codex", args };
    }
    case "agy": {
      // agy's --print takes the prompt as its value: bare `--print` swallows the
      // next flag. It has no --sandbox; --mode carries the permission posture,
      // and --effort carries the reasoning effort.
      const args = [`--print=${prompt}`, "--output-format", "text"];
      if (agent.model) args.push("--model", agent.model);
      if (agent.effort) args.push("--effort", agent.effort);
      args.push("--mode", agent.sandbox === "read-only" ? "plan" : "accept-edits");
      // Headless has no prompt to approve tools: without this agy auto-denies
      // and returns no output. --mode plan keeps a read-only dispatch read-only.
      args.push("--dangerously-skip-permissions");
      return { command: "agy", args };
    }
    default:
      throw new Error(
        `Oneshot dispatch supports only the claude and codex CLIs; harness "${launcher as string}" runs in mission mode (the default). Set dispatch: mission or change the agent's runtime selection.`,
      );
  }
}

export { MAX_OUTPUT_BYTES };
export type { RunOpts };
