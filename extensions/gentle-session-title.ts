// Fork-local dynamic session titles (odd/tasks/session-title-dynamic.md T3, S1–S4).
//
// Wires pi's session hooks to lib/session-title.ts: after every completed
// assistant turn (turn_end / agent_settled) one economical model call keeps the
// session name at `<base> — <topic>`, where the base is the project name unless
// the human set a /name (then that name is the base, S4). The state survives
// reload/resume through a custom session entry, replayed on session_start the
// way gentle-agents' stateCache does. Never runs in delegated child sessions,
// never throws into the session, and only renames when the composed title
// actually changes; /session-title (off | on | auto) drives it.

import { completeSimple } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isChildSession } from "../lib/child-session.ts";
import { isInteractiveMode } from "../lib/rpc-host.ts";
import {
	SESSION_TITLE_COMMAND,
	SESSION_TITLE_ENTRY,
	encodeSessionTitleState,
	isSessionTitleEnabled,
	lastMessageExcerpts,
	cleanTitleText,
	manualBaseFromName,
	runSessionTitleCheck,
	sessionTitleStateFromBranch,
	type SessionTitleCheckDeps,
	type SessionTitleRegistry,
	type SessionTitleState,
} from "../lib/session-title.ts";

const USAGE = "Usage: /session-title off | on | auto";

export interface SessionTitleExtensionOptions {
	env?: NodeJS.ProcessEnv;
	/** The completion seam; production uses pi-ai's completeSimple (tests inject a fake). */
	complete?: SessionTitleCheckDeps["complete"];
	/** The git-top read for the project base; tests inject one. */
	gitTop?: (cwd: string) => Promise<string | undefined>;
	modelSelection?: string;
	timeoutMs?: number;
	now?: () => number;
}

interface SessionTitleLive {
	sessionId: string;
	manager: ExtensionContext["sessionManager"];
	registry: SessionTitleRegistry | undefined;
	state: SessionTitleState;
	busy: boolean;
	/** turn_end's messageEntryId as last checked: turn_end and agent_settled
	 * describe the same completed turn, and the cheap model answers once. */
	checkedEntry?: string;
	/** Whether a check already ran during the current agent run. */
	runChecked: boolean;
}

export function createSessionTitleExtension(options: SessionTitleExtensionOptions = {}) {
	return (pi: ExtensionAPI): void => {
		const env = options.env ?? process.env;
		// Delegated children are not sessions a human names.
		if (isChildSession(env)) return;
		// Skip when this host lacks the session-title surface entirely.
		if (typeof pi.setSessionName !== "function" || typeof pi.appendEntry !== "function" || typeof pi.registerCommand !== "function") return;

		let live: SessionTitleLive | undefined;

		const owns = (ctx: ExtensionContext | undefined): boolean => {
			if (!live || !ctx) return false;
			try { return ctx.sessionManager.getSessionId?.() === live.sessionId; } catch { return false; }
		};
		const currentName = (): string | undefined => {
			try { return live?.manager.getSessionName?.(); } catch { return undefined; }
		};
		const persist = (): void => {
			if (!live) return;
			try { pi.appendEntry(SESSION_TITLE_ENTRY, encodeSessionTitleState(live.state)); } catch { /* naming must never break the session */ }
		};
		// A live name we did not set ourselves is the human's manual base (S4);
		// our own auto title leaves the stored base alone.
		const refreshManualBase = (): void => {
			if (!live) return;
			const manual = manualBaseFromName(currentName(), live.state.autoTitle);
			if (manual === undefined || manual === live.state.manualBase) return;
			live.state.manualBase = manual;
			persist();
		};
		const requestCheck = (): void => {
			if (!live || live.busy || !isSessionTitleEnabled(live.state)) return;
			live.busy = true;
			void runCheck().catch(() => undefined).finally(() => {
				if (live) live.busy = false;
			});
		};
		const runCheck = async (): Promise<void> => {
			const session = live;
			if (!session) return;
			let excerpts: ReturnType<typeof lastMessageExcerpts> = {};
			try { excerpts = lastMessageExcerpts(session.manager.getBranch()); } catch { /* stale context: the excerpts are optional */ }
			const result = await runSessionTitleCheck(
				{
					cwd: session.manager.getCwd(),
					currentName: currentName(),
					state: session.state,
					...(excerpts.user === undefined ? {} : { userExcerpt: excerpts.user }),
					...(excerpts.assistant === undefined ? {} : { assistantExcerpt: excerpts.assistant }),
				},
				{
					registry: session.registry,
					complete: options.complete ?? completeSimple,
					...(options.modelSelection === undefined ? {} : { modelSelection: options.modelSelection }),
					...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
					...(options.gitTop === undefined ? {} : { gitTop: options.gitTop }),
					...(options.now === undefined ? {} : { now: options.now }),
				},
			);
			if (live !== session) return;
			const before = JSON.stringify(session.state);
			session.state = result.state;
			if (result.kind === "applied") {
				try { pi.setSessionName(result.title); } catch { /* the name matters less than the session */ }
			}
			if (result.kind === "applied" || JSON.stringify(session.state) !== before) persist();
		};

		pi.on("session_start", (_event, ctx) => {
			// Sessions a human watches: the interactive TUI or an interactive RPC host.
			try {
				if (!ctx.hasUI || !isInteractiveMode(ctx.mode, env) || !ctx.sessionManager.getSessionId()) { live = undefined; return; }
				live = {
					sessionId: ctx.sessionManager.getSessionId(),
					manager: ctx.sessionManager,
					registry: ctx.modelRegistry as SessionTitleRegistry | undefined,
					state: sessionTitleStateFromBranch(ctx.sessionManager.getBranch()),
					busy: false,
					runChecked: false,
				};
				refreshManualBase();
			} catch { live = undefined; }
		});
		pi.on("session_info_changed", (_event, ctx) => {
			if (!owns(ctx)) return;
			refreshManualBase();
		});
		pi.on("session_shutdown", (_event, ctx) => { if (owns(ctx)) live = undefined; });
		pi.on("turn_end", (event, ctx) => {
			if (!owns(ctx) || !live) return;
			const entryId = (event as { messageEntryId?: string }).messageEntryId;
			if (typeof entryId === "string" && entryId.length > 0) {
				if (live.checkedEntry === entryId) return;
				live.checkedEntry = entryId;
			}
			live.runChecked = true;
			requestCheck();
		});
		pi.on("agent_settled", (_event, ctx) => {
			if (!owns(ctx) || !live) return;
			// turn_end already checked this run's final turn; agent_settled only
			// covers runs that ended without one.
			if (live.runChecked) return;
			live.runChecked = true;
			requestCheck();
		});
		pi.on("agent_start", (_event, ctx) => { if (owns(ctx) && live) live.runChecked = false; });

		pi.registerCommand(SESSION_TITLE_COMMAND, {
			description: "Automatic session titles: off, on, or auto (a /name you set stays fixed; auto returns to automatic titles).",
			handler: async (args, ctx) => {
				if (!ctx.hasUI) return;
				const arg = args.trim().toLowerCase();
				if (!live) return ctx.ui.notify("Session titles track no session here.", "info");
				if (arg === "") {
					const base = live.state.manualBase ?? "project";
					return ctx.ui.notify(`Session titles ${isSessionTitleEnabled(live.state) ? "on" : "off"} · base: ${base}${live.state.lastTopic === undefined ? "" : ` · topic: ${live.state.lastTopic}`}`, "info");
				}
				if (arg === "off") {
					live.state.enabled = false;
					persist();
					return ctx.ui.notify("Automatic session titles off. The current name stays.", "info");
				}
				if (arg === "on") {
					live.state.enabled = true;
					persist();
					return ctx.ui.notify("Automatic session titles on.", "info");
				}
				if (arg === "auto") {
					delete live.state.manualBase;
					const current = currentName();
					if (current !== undefined) live.state.autoTitle = cleanTitleText(current);
					persist();
					requestCheck();
					return ctx.ui.notify("Manual name forgotten; titles return to the project name on the next check.", "info");
				}
				return ctx.ui.notify(USAGE, "warning");
			},
		});
	};
}

export default createSessionTitleExtension();
