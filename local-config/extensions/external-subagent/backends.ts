/**
 * Mission backends (T3b): herdr terminal TUI vs herdr desktop. Mission-mode
 * dispatch and callbacks must work from BOTH stacks, selected at runtime per
 * S7. One mission always runs on exactly one backend — protocols are never
 * mixed, and pane ids and hc terminal ids are NOT interchangeable (herdr-core
 * skill rule: never translate between them).
 *
 * Detection at mission start (see detectBackend):
 *   HC_TERMINAL_ID nonempty      → desktop (HERDR_* may be stale under the
 *                                  desktop app: ignored when it is set)
 *   HERDR_ENV=1 && HERDR_PANE_ID → terminal
 *   neither                      → clear error
 *
 * Verified CLI facts (2026-12-18; `hc --help`, `hc run/read/send/ls/get/wait
 * --help`, live probe `hc run --bg --json` + `hc get/read/send` + `hc kill/rm`
 * with cleanup, `herdr-app commands`):
 *
 *   Terminal TUI (`/usr/bin/herdr` client/server):
 *     `herdr agent start|prompt|get|read|send-keys`; callback
 *     `herdr agent prompt <HERDR_PANE_ID> "CALLBACK ..."`.
 *
 *     Desktop (herdr-app window + herdr-core `hc`):
 *     `hc run --bg --json --keep --no-parent --outlive-parent --name <unique>
 *     --cwd <dir> --label agent=<n> [--label herdr.space=<id>]
 *     [--label herdr.tab=<id>] -- <agent argv>` (per herdr-app AGENTS.md, the
 *     herdr.space/herdr.tab labels adopt the terminal into the app's space);
 *     `hc get --json <t>` → {state, status (OSC 7501: working/blocked/idle/
 *     done), exit_code, labels, argv}; `hc ls --json --label k=v`;
 *     `hc read <t> --lines N`; `hc send <t> "<text>"`; `hc keys <t> <key...>`.
 *     Callback: `hc send <HC_TERMINAL_ID> "CALLBACK ..."`.
 *
 * Conservative / uncertain (stated per the task contract):
 *   - `herdr-app do space.new {...}` output shape is NOT verified (the app was
 *     not running during validation; no space-listing command exists). The
 *     desktop place is therefore resolved best-effort and idempotency is
 *     approximated; when the id cannot be parsed the agent still runs —
 *     core-only, managed through hc, just not adopted into an app space.
 *   - `hc read` has no `--source recent-unwrapped` equivalent, so the desktop
 *     response tail may include TUI chrome lines.
 */
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { herdrKindBinary } from "./selector.ts";

export interface BackendTarget {
  /** workspace id (terminal) / herdr space id (desktop; "" = core-only). */
  placeId: string;
  /** pane id (terminal) / hc terminal address (desktop). */
  targetId: string;
  tabId?: string;
  label: string;
  reused: boolean;
}

export interface MissionBackend {
  readonly name: "terminal" | "desktop";
  /**
   * The orchestrator's callback/watchdog address (pane id or terminal id),
   * undefined when Pi is not running inside a herdr pane/terminal (no
   * callbacks possible).
   */
  orchestratorId(): string | undefined;
  /** Resolve the project place (workspace / space) for `cwd`. */
  ensurePlace(cwd: string, agentName: string): Promise<string>;
  /** Ensure the agent's place+program is up and interactive; reuse when safe. */
  ensureAgent(
    placeId: string,
    agentName: string,
    kind: string,
    cwd: string,
    model?: string,
    effort?: string,
    sandbox?: string,
  ): Promise<BackendTarget>;
  /** Submit a prompt without waiting for settlement. */
  submitPrompt(targetId: string, prompt: string): void;
  /** Read the agent's latest response tail. */
  readResponse(targetId: string, lines?: number): string;
  /** Reset the agent's session (typed/pasted slash command + Enter). */
  resetSession(targetId: string, kind: string): void;
  /**
   * One poll: current agent status + recent screen/output, or null when the
   * target is unreachable (gone pane / dead hc server).
   */
  pollStatus(targetId: string): { status: string; recent: string } | null;
  /** The exact shell command the agent must run to send a callback. */
  callbackInstruction(orchestratorId: string, payload: string): string;
  /** Send a message (watchdog report) to the orchestrator via this backend. */
  notify(orchestratorId: string, payload: string): void;
}

// ---- shared helpers ----

export function jsonOut<T>(stdout: string): T {
  const line = stdout.trim().split("\n").find((l) => l.trim().startsWith("{"));
  return JSON.parse(line ?? "{}") as T;
}

export function workspaceLabelFor(cwd: string): string {
  return cwd.split("/").filter(Boolean).pop() ?? "default";
}

/** Per-CLI session-reset command (typed as a slash command + Enter). */
export const RESET_COMMANDS: Record<string, string> = {
  claude: "/clear",
  codex: "/new",
  opencode: "/new",
  pi: "/new",
};

export function launcherKind(launcher?: string): string {
  // Legacy frontmatter spellings map to herdr kinds; anything else passes
  // through (herdr validates against its supported kind list at start).
  switch (launcher) {
    case "claude-code": return "claude";
    case "herdr": return "opencode";
    case undefined: return "claude";
    default: return launcher;
  }
}

/** Model/permission flags the CLIs accept at start (verified in missions.ts). */
export function agentArgsFor(kind: string, model?: string, effort?: string, sandbox?: string): string[] {
  const agentArgs: string[] = [];
  if (model && (kind === "agy" || kind === "claude")) agentArgs.push("--model", model);
  if (effort && kind === "agy") agentArgs.push("--effort", effort);
  if (kind === "agy") {
    // Interactive agy prompts for permission on the callback command (herdr is
    // not a "safe" command) and would sit blocked; auto-approve like oneshot.
    // --mode carries the write posture so a read-only row stays read-only.
    agentArgs.push("--dangerously-skip-permissions", "--mode", sandbox === "read-only" ? "plan" : "accept-edits");
  }
  if (kind === "claude" && sandbox && sandbox !== "read-only") {
    // Interactive claude auto-approves edits and the callback command; a
    // read-only row keeps its default (its prompt forbids writes).
    agentArgs.push("--permission-mode", "acceptEdits", "--dangerously-skip-permissions");
  }
  return agentArgs;
}

/** Project-trust dialog that otherwise leaves the agent blocked before any prompt. */
const TRUST_PATTERN = /project you created or one you trust|do you trust|trust the contents/i;

// ---- terminal TUI backend (current herdr CLI calls, preserved verbatim) ----

function herdr(args: string[], opts: { timeoutMs?: number } = {}): string {
  return execFileSync("herdr", args, {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 60_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

interface WorkspaceList { result: { workspaces: Array<{ workspace_id: string; label: string; tab_count: number }> } }
interface TabCreate { result: { tab: { tab_id: string }; root_pane: { pane_id: string } } }

export class TerminalBackend implements MissionBackend {
  readonly name = "terminal" as const;

  orchestratorId(): string | undefined {
    return process.env.HERDR_PANE_ID;
  }

  /** Find or create the project workspace for `cwd` (was ensureWorkspace). */
  ensurePlace(cwd: string): Promise<string> {
    return Promise.resolve(this.ensureWorkspace(cwd));
  }

  ensureWorkspace(cwd: string): string {
    const label = workspaceLabelFor(cwd);
    const list = jsonOut<WorkspaceList>(herdr(["workspace", "list"]));
    const existing = list.result.workspaces.find((w) => w.label === label);
    if (existing) return existing.workspace_id;
    const created = jsonOut<TabCreate>(herdr(["workspace", "create", "--label", label]));
    // workspace create returns a tab-shaped result in some builds; fall back to
    // listing when the id is absent.
    const id = (created.result as { tab?: { tab_id?: string }; workspace_id?: string } as unknown as { workspace_id?: string }).workspace_id;
    if (id) return id;
    const relist = jsonOut<WorkspaceList>(herdr(["workspace", "list"]));
    const found = relist.result.workspaces.find((w) => w.label === label);
    if (!found) throw new Error(`Could not create Herdr workspace "${label}"`);
    return found.workspace_id;
  }

  async ensureAgent(
    placeId: string,
    agentName: string,
    kind: string,
    cwd: string,
    model?: string,
    effort?: string,
    sandbox?: string,
  ): Promise<BackendTarget> {
    const target = this.ensureAgentTab(placeId, agentName, kind, cwd, model, effort, sandbox);
    return {
      placeId: target.workspaceId,
      targetId: target.paneId,
      tabId: target.tabId,
      label: target.agentLabel,
      reused: target.reused,
    };
  }

  /**
   * Ensure an agent tab exists in the workspace and its agent is started and
   * ready. Reuses the existing tab (label = agent name) so successive dispatches
   * keep the same pane — matches the per-project pane-reuse practice.
   */
  ensureAgentTab(
    workspaceId: string,
    agentName: string,
    kind: string,
    cwd: string,
    model?: string,
    effort?: string,
    sandbox?: string,
  ): { workspaceId: string; tabId: string; paneId: string; agentLabel: string; reused: boolean } {
    const tabs = jsonOut<{ result: { tabs: Array<{ tab_id: string; label: string; pane_count: number }> } }>(herdr(["tab", "list"]));
    const sameLabel = tabs.result.tabs.filter((t) => t.label === agentName || String(t.label ?? "").startsWith(`${agentName}#`));
    let tabLabel = agentName;
    let existing: (typeof tabs.result.tabs)[number] | undefined;
    if (kind === "agy") {
      // agy has no slash command to start a clean conversation (/help lists none:
      // /agents /config /credits /effort /hooks /model /permissions /plugin /skills
      // /usage), so a reused tab would carry the previous dispatch's context. A
      // fresh tab per dispatch is the reset — but never kill a sibling dispatch
      // (e.g. parallel scouts of the same agent name) that is still working.
      let busy = false;
      try {
        const agentsNow = jsonOut<{ result: { agents: Array<{ pane_id: string; tab_id: string; agent_status: string }> } }>(
          herdr(["agent", "list"]),
        );
        busy = sameLabel.some((t) => agentsNow.result.agents.some((a) => a.tab_id === t.tab_id && a.agent_status === "working"));
      } catch { /* cannot tell: assume free */ }
      if (busy) {
        let n = 2;
        const labels = new Set(tabs.result.tabs.map((t) => String(t.label ?? "")));
        while (labels.has(`${agentName}#${n}`)) n++;
        tabLabel = `${agentName}#${n}`;
      } else {
        for (const t of sameLabel) {
          try {
            herdr(["tab", "close", t.tab_id]);
          } catch { /* already gone */ }
        }
      }
    } else {
      existing = sameLabel.find((t) => t.label === agentName);
    }
    const tab = kind === "agy" ? undefined : existing;
    if (tab) {
      // Already open: locate its agent pane.
      const agents = jsonOut<{ result: { agents: Array<{ pane_id: string; tab_id: string; agent_status: string }> } }>(
        herdr(["agent", "list"]),
      );
      const pane = agents.result.agents.find((a) => a.tab_id === tab.tab_id);
      if (pane) {
        return { workspaceId, tabId: tab.tab_id, paneId: pane.pane_id, agentLabel: agentName, reused: true };
      }
    }

    const created = jsonOut<TabCreate>(
      herdr(["tab", "create", "--workspace", workspaceId, "--label", tabLabel, "--cwd", cwd]),
    );
    const tabId = created.result.tab.tab_id;
    const paneId = created.result.root_pane.pane_id;
    // The agent needs the pane at an interactive shell prompt; tab create gives
    // exactly that. Startup readiness is retried by the caller via waitAgent.
    // Pass the row's model to the CLIs we verified accept it at start: claude and
    // agy (--model); agy also takes --effort. Other kinds keep their own default.
    startAgentWithTrust(paneId, agentName, kind, agentArgsFor(kind, model, effort, sandbox));
    return { workspaceId, tabId, paneId, agentLabel: agentName, reused: false };
  }

  /** Submit a prompt without waiting for settlement. */
  submitPrompt(paneId: string, prompt: string): void {
    execFileSync("herdr", ["agent", "prompt", paneId, prompt], {
      encoding: "utf8",
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  /**
   * Read the agent's latest response from the pane. recent-unwrapped with a
   * generous window: small `--lines` grabs mostly blank UI rows and misses the
   * assistant turn (observed). Returns the last non-blank lines.
   */
  readResponse(paneId: string, lines = 200): string {
    const out = herdr(["agent", "read", paneId, "--source", "recent-unwrapped", "--lines", String(lines)]);
    const nonBlank = out.split("\n").filter((l) => l.trim().length > 0);
    return nonBlank.slice(-40).join("\n");
  }

  /** Reset the agent's session so the next dispatch starts with clean context. */
  resetSession(paneId: string, kind: string): void {
    const command = RESET_COMMANDS[kind] ?? "/new";
    const keys = [command.slice(0, 1), ...command.slice(1).split(""), "enter"];
    herdr(["agent", "send-keys", paneId, ...keys]);
  }

  /** One watchdog poll: agent status + recent output (same calls the watcher made). */
  pollStatus(paneId: string): { status: string; recent: string } | null {
    let status = "unknown";
    try {
      const parsed = jsonOut<{ result?: { agent?: { agent_status?: string } } }>(herdr(["agent", "get", paneId]));
      status = parsed.result?.agent?.agent_status ?? "unknown";
    } catch {
      return null; // pane gone or herdr unreachable
    }
    let recent = "";
    try {
      recent = herdr(["agent", "read", paneId, "--source", "recent-unwrapped", "--lines", "120"]);
    } catch { /* status is still valid without the recent tail */ }
    return { status, recent };
  }

  /** Watchdog report (was the watcher's report(): herdr agent prompt). */
  notify(orchestratorId: string, payload: string): void {
    execFileSync(
      "herdr",
      ["agent", "prompt", orchestratorId, payload],
      { timeout: 30_000, stdio: "ignore" },
    );
  }

  callbackInstruction(orchestratorId: string, payload: string): string {
    return `herdr agent prompt ${orchestratorId} "${payload}"`;
  }
}

/** Start the agent in the pane; accept a first-run project trust dialog (agy,
 * claude) that otherwise leaves the pane blocked before any prompt. */
function startAgentWithTrust(paneId: string, agentName: string, kind: string, agentArgs: string[]): void {
  const args = ["agent", "start", agentName, "--kind", kind, "--pane", paneId, "--timeout", "120000", ...(agentArgs.length ? ["--", ...agentArgs] : [])];
  try {
    herdr(args, { timeoutMs: 130_000 });
    return;
  } catch (error) {
    let text = "";
    for (const source of ["visible", "detection"]) {
      try {
        text = herdr(["agent", "read", paneId, "--source", source, "--lines", "40"]);
      } catch { /* try next source */ }
      if (TRUST_PATTERN.test(text)) break;
    }
    if (!TRUST_PATTERN.test(text)) throw error;
    // Choose the affirmative option: claude highlights "No, exit" first, agy
    // highlights "Yes, I trust this folder".
    if (/[❯>]\s*No,\s*exit/i.test(text)) herdr(["agent", "send-keys", paneId, "down"]);
    herdr(["agent", "send-keys", paneId, "enter"]);
    for (let i = 0; i < 20; i++) {
      try {
        execFileSync("sleep", ["1"]);
        if (/"interactive_ready":\s*true/.test(herdr(["agent", "get", paneId]))) return;
      } catch { /* keep waiting */ }
    }
    return;
  }
}

// ---- desktop backend (herdr-app + herdr-core `hc`) ----

function hc(args: string[], opts: { timeoutMs?: number } = {}): string {
  return execFileSync("hc", args, {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 60_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function herdrApp(args: string[], opts: { timeoutMs?: number } = {}): string {
  return execFileSync("herdr-app", args, {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

interface HcTerminal {
  address: string;
  name: string;
  cwd: string;
  state: string;
}

interface HcGet extends HcTerminal {
  status?: string | null;
  exit_code?: number | null;
  labels?: Record<string, string>;
  argv?: string[];
}

function sameCwd(a: string, b: string): boolean {
  try {
    return path.resolve(a) === path.resolve(b);
  } catch {
    return a === b;
  }
}

/** hc --name must be unique among live terminals: 1-32 of a-z 0-9 - _ . */
function sanitizeHcName(agentName: string): string {
  const clean = agentName.toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  return clean || "agent";
}

/**
 * Parse a `herdr-app do space.new` result for space/tab ids. The exact output
 * shape is NOT verified (see file header): accept any JSON object whose fields
 * carry an id under the plausible key names, else return nothing (core-only).
 */
function parseSpaceIds(stdout: string): { spaceId?: string; tabId?: string } {
  let parsed: unknown;
  try {
    const line = stdout.trim().split("\n").find((l) => l.trim().startsWith("{") || l.trim().startsWith("["));
    parsed = JSON.parse(line ?? stdout);
  } catch {
    return {};
  }
  const found: { spaceId?: string; tabId?: string } = {};
  const visit = (node: unknown): void => {
    if (found.spaceId && found.tabId) return;
    if (Array.isArray(node)) {
      for (const v of node) visit(v);
      return;
    }
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (typeof v === "string") {
          if ((k === "space_id" || k === "spaceId" || k === "space") && !found.spaceId) found.spaceId = v;
          else if ((k === "tab_id" || k === "tabId" || k === "tab") && !found.tabId) found.tabId = v;
        } else {
          visit(v);
        }
      }
    }
  };
  visit(parsed);
  return found;
}

export class DesktopBackend implements MissionBackend {
  readonly name = "desktop" as const;

  /** How long `hc get` may stay status-null (OSC 7501 absent) before the
   * trust check and first prompt go ahead anyway. */
  private static readonly READY_TIMEOUT_MS = 120_000;

  /** cwd → herdr space id resolved this process ("" = core-only). */
  private spaceCache = new Map<string, string>();

  orchestratorId(): string | undefined {
    const id = process.env.HC_TERMINAL_ID?.trim();
    return id || undefined;
  }

  /**
   * Resolve the project's herdr space for `cwd`: from an existing project
   * terminal's herdr.space adoption label, else from this process's cache.
   * herdr-app exposes no space listing from the CLI, so spaces are CREATED on
   * the ensureAgent path only (never here) — a reused agent never creates a
   * duplicate space.
   */
  async ensurePlace(cwd: string): Promise<string> {
    const key = path.resolve(cwd);
    if (this.spaceCache.has(key)) return this.spaceCache.get(key) ?? "";
    let spaceId = "";
    try {
      const list = jsonOut<{ terminals?: HcTerminal[] }>(hc(["ls", "--json"]));
      for (const t of list.terminals ?? []) {
        if (!sameCwd(t.cwd, cwd)) continue;
        const g = jsonOut<HcGet>(hc(["get", "--json", t.address]));
        const sid = g.labels?.["herdr.space"];
        if (sid) {
          spaceId = sid;
          break;
        }
      }
    } catch { /* hc unreachable: core-only when the agent runs at all */ }
    this.spaceCache.set(key, spaceId);
    return spaceId;
  }

  /**
   * Best-effort place creation (once per cwd per process): ask herdr-app for a
   * project space. If the app is unreachable or its output is not parseable,
   * the agent runs core-only (hc-managed, visible via `hc ls`, not adopted
   * into an app space) and the mission still works end to end.
   */
  private createSpaceIfPossible(cwd: string): string {
    const key = path.resolve(cwd);
    if (this.spaceCache.has(key)) return this.spaceCache.get(key) ?? "";
    let spaceId = "";
    try {
      const out = herdrApp([
        "do",
        "space.new",
        JSON.stringify({ name: workspaceLabelFor(cwd), folder: cwd, focus: false }),
      ]);
      spaceId = parseSpaceIds(out).spaceId ?? "";
    } catch { /* herdr-app unavailable: core-only place */ }
    this.spaceCache.set(key, spaceId);
    return spaceId;
  }

  /**
   * Find live terminals carrying the `agent=<name>` label (our adoption
   * marker), enriched with hc get facts: status, labels, argv[0].
   */
  private findByLabel(agentName: string): Array<HcGet & { address: string }> {
    let list: { terminals?: HcTerminal[] };
    try {
      list = jsonOut(hc(["ls", "--json", "--label", `agent=${agentName}`]));
    } catch {
      return [];
    }
    const out: Array<HcGet & { address: string }> = [];
    for (const t of list.terminals ?? []) {
      try {
        const g = jsonOut<HcGet>(hc(["get", "--json", t.address]));
        out.push({ ...t, status: g.status ?? null, labels: g.labels ?? {}, argv: g.argv, exit_code: g.exit_code ?? null });
      } catch { /* keep the ls-level facts only */ }
    }
    return out;
  }

  async ensureAgent(
    placeId: string,
    agentName: string,
    kind: string,
    cwd: string,
    model?: string,
    effort?: string,
    sandbox?: string,
  ): Promise<BackendTarget> {
    const bin = herdrKindBinary(kind);
    if (!bin) throw new Error(`No binary known for herdr agent kind "${kind}"`);
    const existing = this.findByLabel(agentName);

    let uniqueName = sanitizeHcName(agentName);
    if (kind === "agy") {
      // agy has no slash command to start a clean conversation, so a reused
      // terminal would carry the previous dispatch's context. A fresh terminal
      // per dispatch is the reset — but never kill a sibling dispatch (e.g.
      // parallel scouts of the same agent name) that is still working.
      const busy = existing.some((t) => t.status === "working");
      if (busy) {
        const names = new Set(this.liveNames());
        let n = 2;
        while (names.has(`${uniqueName}-${n}`)) n++;
        uniqueName = `${uniqueName}-${n}`;
      } else {
        for (const t of existing) {
          try { hc(["kill", t.address]); } catch { /* already gone */ }
          try { hc(["rm", t.address]); } catch { /* not finished: leave it */ }
        }
      }
    } else {
      // Reuse the same-project terminal so successive dispatches keep the
      // session (reset via resetSession between dispatches, as on terminal).
      const match = existing.find(
        (t) =>
          t.state === "live" &&
          sameCwd(t.cwd, cwd) &&
          (t.argv === undefined || t.argv.length === 0 || t.argv[0] === bin),
      );
      if (match) {
        return {
          placeId: match.labels?.["herdr.space"] ?? "",
          targetId: match.address,
          tabId: match.labels?.["herdr.tab"],
          label: agentName,
          reused: true,
        };
      }
    }

    // New agent terminal: adopt into the project's space when the app gave us
    // one; keep it outlive-parent so it survives the orchestrator's turn end.
    const spaceId = placeId || this.createSpaceIfPossible(cwd);
    const labels = ["--label", `agent=${agentName}`];
    if (spaceId) labels.push("--label", `herdr.space=${spaceId}`);
    const argv = [bin, ...agentArgsFor(kind, model, effort, sandbox)];
    const out = jsonOut<{ address?: string }>(
      hc([
        "run", "--bg", "--json", "--keep", "--no-parent", "--outlive-parent",
        "--name", uniqueName, "--cwd", cwd, ...labels, "--", ...argv,
      ]),
    );
    const targetId = out.address;
    if (!targetId) throw new Error(`hc run returned no terminal address for agent "${agentName}"`);
    await this.waitReady(targetId);
    this.resolveTrustIfBlocked(targetId);
    return { placeId: spaceId, targetId, label: agentName, reused: false };
  }

  private liveNames(): string[] {
    try {
      const list = jsonOut<{ terminals?: HcTerminal[] }>(hc(["ls", "--json"]));
      return (list.terminals ?? []).map((t) => t.name);
    } catch {
      return [];
    }
  }

  /** Wait until the agent reports a status (OSC 7501) — its TUI is up. */
  private async waitReady(targetId: string): Promise<void> {
    const deadline = Date.now() + DesktopBackend.READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1_000));
      try {
        const g = jsonOut<HcGet>(hc(["get", "--json", targetId]));
        if ((g.state ?? "live") !== "live") return; // exited during startup
        if (g.status != null) return;
      } catch {
        return; // unreachable: let the caller's first command fail visibly
      }
    }
  }

  /** Accept a first-run project trust dialog (claude, agy), same as terminal. */
  private resolveTrustIfBlocked(targetId: string): void {
    let text = "";
    try {
      text = hc(["read", targetId, "--lines", "40"]);
    } catch {
      return;
    }
    if (!TRUST_PATTERN.test(text)) return;
    // Choose the affirmative option: claude highlights "No, exit" first, agy
    // highlights "Yes, I trust this folder".
    if (/[❯>]\s*No,\s*exit/i.test(text)) {
      try { hc(["keys", targetId, "down"]); } catch { /* keep going */ }
    }
    try { hc(["keys", targetId, "enter"]); } catch { /* keep going */ }
  }

  /** Submit a prompt without waiting: hc send pastes and presses Enter. */
  submitPrompt(targetId: string, prompt: string): void {
    hc(["send", "--json", targetId, prompt]);
  }

  /**
   * Read the agent's latest response tail. `hc read` prints screen + history
   * (no --source recent-unwrapped equivalent): the tail may include TUI chrome.
   */
  readResponse(targetId: string, lines = 200): string {
    const out = hc(["read", targetId, "--lines", String(lines)]);
    const nonBlank = out.split("\n").filter((l) => l.trim().length > 0);
    return nonBlank.slice(-40).join("\n");
  }

  /** Reset the agent's session: paste the slash command and press Enter. */
  resetSession(targetId: string, kind: string): void {
    hc(["send", targetId, RESET_COMMANDS[kind] ?? "/new"]);
  }

  /** One watchdog poll: OSC 7501 status + screen/history tail. */
  pollStatus(targetId: string): { status: string; recent: string } | null {
    let status = "unknown";
    try {
      const g = jsonOut<HcGet>(hc(["get", "--json", targetId]));
      status = g.status ?? ((g.state ?? "unknown") === "finished" ? "finished" : "unknown");
    } catch {
      return null; // terminal gone or hc unreachable
    }
    let recent = "";
    try {
      recent = hc(["read", targetId, "--lines", "120"]);
    } catch { /* status is still valid without the recent tail */ }
    return { status, recent };
  }

  /** Watchdog report (desktop protocol: hc send into the orchestrator terminal). */
  notify(orchestratorId: string, payload: string): void {
    hc(["send", orchestratorId, payload]);
  }

  callbackInstruction(orchestratorId: string, payload: string): string {
    return `hc send ${orchestratorId} "${payload}"`;
  }
}

export const terminalBackend: MissionBackend = new TerminalBackend();
export const desktopBackend: MissionBackend = new DesktopBackend();

const BACKENDS: Record<string, MissionBackend> = {
  terminal: terminalBackend,
  desktop: desktopBackend,
};

export function getBackend(name: string): MissionBackend {
  const backend = BACKENDS[name];
  if (!backend) throw new Error(`Unknown mission backend "${name}" (expected "terminal" or "desktop")`);
  return backend;
}

/**
 * Detect the mission backend from the environment at mission start. HERDR_*
 * may be stale under the desktop app, so HC_TERMINAL_ID wins when set; the
 * two protocols are never mixed in one mission.
 */
export function detectBackend(): MissionBackend {
  const hcTerminal = process.env.HC_TERMINAL_ID?.trim();
  if (hcTerminal) return desktopBackend;
  if (process.env.HERDR_ENV === "1" && process.env.HERDR_PANE_ID?.trim()) return terminalBackend;
  throw new Error(
    "no herdr backend detected: need the desktop env (HC_TERMINAL_ID) or the terminal TUI env (HERDR_ENV=1 + HERDR_PANE_ID). " +
      "Dispatch this agent with dispatch: oneshot, or run the orchestrator inside a herdr pane/terminal.",
  );
}

const CALLBACK_HEADER = "# Completion protocol (mandatory)";
const CALLBACK_RULES = [
  "- Use status=question only when you need a decision or answer from the orchestrator to continue; keep the summary one line.",
  "- After sending the callback, keep waiting for your next instruction; do not end your session.",
];

/**
 * Make the rendered prompt's callback instruction backend-specific. The
 * terminal backend keeps launchers.ts renderPrompt output verbatim (it already
 * emits `herdr agent prompt <HERDR_PANE_ID> ...`). The desktop backend swaps
 * the command for `hc send <HC_TERMINAL_ID> "CALLBACK ..."` (including the
 * stale-HERDR_* case, where the rendered command names a dead pane id), or
 * inserts the section when renderPrompt emitted none (no HERDR_PANE_ID).
 * The CALLBACK event line itself stays protocol-agnostic.
 */
export function adaptPromptForBackend(prompt: string, backend: MissionBackend, agentName: string): string {
  if (backend.name === "terminal") return prompt;
  const orch = backend.orchestratorId();
  if (!orch) return prompt;
  const command = `hc send ${orch} "CALLBACK agent=${agentName} status=<done|failed|blocked|question> summary=<one line>"`;

  const blocks = prompt.split("\n\n");
  const headerIdx = blocks.indexOf(CALLBACK_HEADER);
  if (headerIdx >= 0) {
    const cmdIdx = blocks.findIndex((b) => /^herdr agent prompt \S+ "CALLBACK agent=/.test(b));
    if (cmdIdx >= 0) blocks[cmdIdx] = command;
    const paneRuleIdx = blocks.findIndex((b) =>
      b.startsWith("- Never notify any other pane, and never message the human directly"),
    );
    if (paneRuleIdx >= 0) {
      blocks[paneRuleIdx] =
        "- Never notify any other terminal, and never message the human directly: all human communication goes through the orchestrator.";
    }
    return blocks.join("\n\n");
  }

  const section = [
    CALLBACK_HEADER,
    ``,
    `Herdr state tracking is unreliable; your explicit notification is the source of truth for completion.`,
    `When your turn is COMPLETE — success, failure, or a question you cannot resolve yourself — run exactly:`,
    ``,
    "```bash",
    command,
    "```",
    ``,
    ...CALLBACK_RULES.slice(0, 1),
    "- Never notify any other terminal, and never message the human directly: all human communication goes through the orchestrator.",
    ...CALLBACK_RULES.slice(1),
  ];
  const roleIdx = blocks.indexOf("# Your role definition");
  if (roleIdx >= 0) {
    blocks.splice(roleIdx, 0, "", ...section, "");
    return blocks.join("\n\n");
  }
  return [...blocks, "", ...section].join("\n\n");
}
