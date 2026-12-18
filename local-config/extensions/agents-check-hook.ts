// agents-check-hook.ts — run ~/.local/bin/agents-check once per primary session
// and inject a single compact warning line when it reports FAILs.
//
// - Only in PRIMARY sessions (skips child/subagent sessions via GENTLE_PI_AGENTS_CHILD=1).
// - Runs at most once per process (memoized).
// - Never throws, never modifies any config.

import { execFileSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";

type AgentsCheckSummary = { OK?: number; WARN?: number; FAIL?: number };

interface AgentsCheckOutcome {
	ran: boolean;
	error?: string;
	summary?: AgentsCheckSummary;
}

const CHILD_ENV = "GENTLE_PI_AGENTS_CHILD";
const BIN_OVERRIDE_ENV = "AGENTS_CHECK_BIN";
const DEFAULT_BIN = path.join(os.homedir(), ".local", "bin", "agents-check");
const TIMEOUT_MS = 10_000;

// Memoized so the validator runs at most once per process.
let cachedOutcome: AgentsCheckOutcome | null = null;
let injected = false;

function resolveCheckBin(): string {
	return process.env[BIN_OVERRIDE_ENV]?.trim() || DEFAULT_BIN;
}

function runAgentsCheck(): AgentsCheckOutcome {
	const bin = resolveCheckBin();
	try {
		const stdout = execFileSync(bin, ["--json"], {
			encoding: "utf8",
			timeout: TIMEOUT_MS,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const parsed = JSON.parse(stdout) as { summary?: AgentsCheckSummary };
		if (!parsed || typeof parsed !== "object" || typeof parsed.summary !== "object" || parsed.summary === null) {
			return { ran: true, error: "unparseable summary in JSON output" };
		}
		return { ran: true, summary: parsed.summary };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ran: true, error: message.split("\n")[0].slice(0, 120) };
	}
}

function getOutcomeOnce(): AgentsCheckOutcome {
	if (!cachedOutcome) {
		cachedOutcome = runAgentsCheck();
	}
	return cachedOutcome;
}

function buildWarningLine(outcome: AgentsCheckOutcome): string | null {
	if (outcome.error) {
		return `agents-check: FAIL (validator errored: ${outcome.error}) — run ${DEFAULT_BIN} for details`;
	}
	const summary = outcome.summary ?? {};
	const fail = Number(summary.FAIL ?? 0);
	if (!(fail > 0)) {
		return null; // clean: inject nothing
	}
	const ok = Number(summary.OK ?? 0);
	const warn = Number(summary.WARN ?? 0);
	return `agents-check: ${fail} FAIL (${ok} OK, ${warn} WARN) — run ${DEFAULT_BIN} for details`;
}

export default function (pi: any) {
	pi.on("before_agent_start", async (event: any, ctx: any) => {
		if (injected) return;
		// Skip entirely in child/subagent sessions.
		if (process.env[CHILD_ENV] === "1") return;

		const outcome = getOutcomeOnce();
		const warning = buildWarningLine(outcome);
		injected = true; // decided either way: never warn twice

		if (!warning) return;

		// Surface to the user too, when a UI is present.
		try {
			if (ctx?.ui && typeof ctx.ui.notify === "function") {
				ctx.ui.notify(warning, "warning");
			}
		} catch {
			// never throw from the hook
		}

		// Inject one persistent line into the session context for the LLM.
		return {
			message: {
				customType: "agents-check-warning",
				content: warning,
				display: true,
			},
		};
	});
}
