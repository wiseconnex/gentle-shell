/**
 * Watchdog for a dispatched external agent (runs as a detached child of the
 * orchestrator's Pi process). The agent's explicit CALLBACK notification is
 * the source of truth for completion; the watchdog covers the failure mode
 * where the agent ends or fails silently and never sends it.
 *
 * T3b: argv carries the mission's backend name and its target id, so polling
 * and reporting go through the SAME backend as the dispatch — `herdr agent
 * get/read` + `herdr agent prompt` (terminal TUI) or `hc get/read` + `hc send`
 * (desktop). The CALLBACK event line itself stays protocol-agnostic.
 *
 * Loop: poll the backend every INTERVAL. On a terminal state
 * (done/idle/blocked/finished) sustained for GRACE_MS with no callback marker
 * observed in the agent's recent output, report the silent settlement to the
 * orchestrator. Report also fires on crash of the target itself.
 * Exits after MAX_MS or when a CALLBACK appears in the agent output.
 */
import { getBackend, type MissionBackend } from "./backends.ts";

const [backendName, targetId, agentName, orchestrator, maxMsArg] = process.argv.slice(2);
const INTERVAL_MS = 15_000;
const GRACE_MS = 45_000;
const MAX_MS = Number(maxMsArg) || 3_600_000;

const usage = "usage: watcher.ts <terminal|desktop> <targetId> <agentName> <orchestratorId> [maxMs]";

let backend: MissionBackend;
try {
  if (!backendName || !targetId || !agentName || !orchestrator) throw new Error("missing argv");
  backend = getBackend(backendName);
} catch {
  console.error(`${usage} (got: ${process.argv.slice(2).join(" ") || "none"})`);
  process.exit(2);
}

function report(text: string): void {
  try {
    backend.notify(orchestrator, `WATCHDOG agent=${agentName}: ${text}`);
  } catch {
    // Orchestrator unreachable: keep polling until MAX_MS.
  }
}

const deadline = Date.now() + MAX_MS;
let settledSince: number | null = null;
let reported = false;

while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, INTERVAL_MS));

  const poll = backend.pollStatus(targetId);
  if (poll === null) {
    // Target gone or backend CLI unreachable: report once and stop.
    if (!reported) {
      report(`target ${targetId} unreachable — mission may have crashed silently. Verify the ${backend.name} place.`);
      reported = true;
    }
    continue;
  }
  const { status, recent } = poll;

  // Callback already sent by the agent itself? (visible in its recent output)
  if (recent.includes("CALLBACK") || /(herdr agent prompt|hc send)[^\n]*CALLBACK/.test(recent)) {
    process.exit(0); // agent notified on its own: watchdog stands down
  }

  if (status === "working" || status === "unknown") {
    settledSince = null;
    continue;
  }

  // Terminal state (done/idle/blocked/finished): start/continue the grace clock.
  if (settledSince === null) settledSince = Date.now();
  if (!reported && Date.now() - settledSince > GRACE_MS) {
    report(
      `agent settled in state "${status}" for ${Math.round((Date.now() - settledSince) / 1000)}s with NO callback notification — possible silent completion or failure. Last output tail was checked for CALLBACK and none found.`,
    );
    reported = true; // report once per settlement; keep watching for changes
  }
  if (status === "working") reported = false; // resumed work: rearm
}
