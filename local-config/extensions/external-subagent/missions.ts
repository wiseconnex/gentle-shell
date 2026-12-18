/**
 * Mission mode (the user's proven practice): open the project as a Herdr
 * place, give each agent its own tab/terminal in that place, dispatch prompts
 * interactively, read the response, and reset the session between dispatches
 * to avoid context contamination. One-shot headless (`-p`/`exec`) stays
 * available but is no longer the default for external agents.
 *
 * T3b: the transport is selected at mission start (backends.ts detectBackend):
 * the herdr terminal TUI (HERDR_ENV=1 + HERDR_PANE_ID) or the herdr desktop
 * app (HC_TERMINAL_ID). Every protocol call goes through the selected backend;
 * the herdr CLI calls for the terminal backend live in backends.ts verbatim.
 */
import { spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  adaptPromptForBackend,
  detectBackend,
  launcherKind,
  type BackendTarget,
  type MissionBackend,
} from "./backends.ts";
import type { AgentDef, DispatchResult } from "./types.ts";
import { renderPrompt } from "./launchers.ts";

export type { BackendTarget as MissionTarget } from "./backends.ts";
export { RESET_COMMANDS, launcherKind, terminalBackend, desktopBackend, detectBackend } from "./backends.ts";

/**
 * Mission dispatch through the extension's DispatchResult interface: open or
 * reuse the agent's tab in the project's place (workspace / space), submit the
 * rendered prompt, and return the non-blocking receipt. The agent's explicit
 * CALLBACK notification is the completion signal; the detached watchdog covers
 * silent endings. The real deliverable for workspace agents is the worktree
 * diff, verified by checkDiffSurfaces in index.ts.
 */
export async function runMission(opts: {
  agent: AgentDef;
  task: string;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  backend?: MissionBackend;
}): Promise<DispatchResult> {
  const { agent, task, cwd, timeoutMs, signal } = opts;
  const kind = launcherKind(agent.launcher);
  const abortCheck = () => signal?.aborted ?? false;

  let backend: MissionBackend;
  let target: BackendTarget;
  try {
    if (abortCheck()) throw new Error("Mission aborted before starting");
    backend = opts.backend ?? detectBackend();
    const placeId = await backend.ensurePlace(cwd, agent.name);
    target = await backend.ensureAgent(placeId, agent.name, kind, cwd, agent.model, agent.effort, agent.sandbox);
  } catch (error) {
    return failResult(agent, kind, error);
  }

  // Model/harness match: a Pi-catalog model on an external harness is a
  // predictable rejection (claude does not know cursor's models). Catch it
  // here, with the catalog, before the mission starts.
  if (agent.model) {
    const { harnessModels } = await import("./harnesses.ts");
    const cat = harnessModels(kind);
    if (cat.models.length > 0 && !cat.models.includes(agent.model)) {
      return {
        agent: agent.name,
        runtime: "external",
        launcher: agent.launcher ?? "herdr",
        exitCode: null,
        output: [
          `--- model/harness mismatch ---`,
          `Model "${agent.model}" is not in the ${kind} catalog.`,
          `Catalog source: ${cat.source}. Available: ${cat.models.slice(0, 8).join(", ")}${cat.models.length > 8 ? ", …" : ""}`,
          `Fix it in /gentle:profiles: pick the model from the harness card, or set default.`,
        ].join("\n"),
        truncated: false,
        timedOut: false,
      };
    }
  }

  const prompt = adaptPromptForBackend(renderPrompt(agent, task), backend, agent.name);
  let submitted = false;
  try {
    // Submit WITHOUT waiting for settlement: herdr/hc state tracking is
    // unreliable (a turn can finish in done while the caller waits for idle).
    // The agent's explicit CALLBACK notification is the completion signal; the
    // watchdog covers silent endings.
    backend.submitPrompt(target.targetId, prompt);
    submitted = true;
  } catch (error) {
    return failResult(agent, kind, error, target);
  }

  let watchdogPid: number | undefined;
  const orchestrator = backend.orchestratorId();
  if (submitted && orchestrator) {
    try {
      const watcherPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "watcher.ts");
      const child = spawn(
        process.execPath,
        // Watcher argv: backend name + backend target id — the watcher polls
        // and reports through the SAME backend as this dispatch.
        [watcherPath, backend.name, target.targetId, agent.name, orchestrator, String(timeoutMs)],
        { detached: true, stdio: "ignore" },
      );
      child.unref();
      watchdogPid = child.pid;
    } catch {
      // Watchdog is a safety net, not a dependency.
    }
  }

  const place = [
    target.targetId,
    target.tabId ? `tab ${target.tabId}` : null,
    target.placeId ? `place ${target.placeId}` : null,
    target.reused ? "reused" : null,
  ].filter(Boolean).join(", ");
  const lines = [
    `backend: ${backend.name}`,
    `place: ${place}`,
    `submitted: yes (no --wait; completion via the agent's CALLBACK)`,
    orchestrator
      ? `watchdog: pid ${watchdogPid ?? "?"} polls every 15s; reports silent settlement to ${orchestrator}`
      : `watchdog: off (no orchestrator target)`,
    `callback target: ${orchestrator ?? "(none)"}`,
  ];
  return {
    agent: agent.name,
    runtime: "external",
    launcher: agent.launcher ?? "herdr",
    exitCode: 0,
    output: lines.filter(Boolean).join("\n"),
    truncated: false,
    timedOut: false,
  };
}

function failResult(agent: AgentDef, kind: string, error: unknown, target?: BackendTarget): DispatchResult {
  return {
    agent: agent.name,
    runtime: "external",
    launcher: agent.launcher ?? "herdr",
    exitCode: null,
    output: [
      target ? `place: ${target.targetId}` : null,
      `--- mission failure (${kind}) ---`,
      error instanceof Error ? error.message : String(error),
    ].filter(Boolean).join("\n"),
    truncated: false,
    timedOut: false,
  };
}
