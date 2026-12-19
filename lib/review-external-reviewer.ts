// Fork-local external review lane (odd/tasks/review-external-lane.md S1/S2).
//
// The native Pi host relay completed reviewer prompts in-process only: a
// routing entry naming an external harness model ("claude/opus") or a bare
// alias ("opus") was refused with `expected the "provider/id" shape`. The
// user's model routing is authoritative, so the relay now also runs a lens on
// an external headless CLI. This module owns the two fork-local pieces:
//
//   1. Lane resolution (resolveExternalReviewerLane): an explicit
//      `harness/model` ref with a known harness kind always takes the
//      external lane; a bare alias takes it through the launcher the role's
//      agent definition declares (`runtime: external`, `launcher: ...`);
//      everything else falls through to the in-process registry path and its
//      fail-closed refusals, unchanged.
//   2. The runner (runExternalReviewer): spawns the harness CLI headlessly,
//      writes the exact provider-materialized prompt bytes to stdin, and
//      returns the CLI's final stdout text as the reviewer result. Reviewers
//      are read-only per harness: claude runs with no permission-mode flag
//      (no acceptEdits), codex uses its read-only sandbox, and agy drops the
//      accept-edits/dangerous-skip flags the fallback lane (lib/external-
//      attempt.ts) grants. The invocation table is ported from that lane;
//      the flags that authorize file edits are deliberately absent.
//
// Failure mapping onto the relay's typed kinds happens in
// lib/review-host-relay.ts; this module only reports what happened.

import { spawn } from "node:child_process";
import { type ExternalProcess, type ExternalSpawn } from "./external-attempt.ts";
import { INPROCESS_REVIEWER_OUTPUT_MAX_BYTES, sanitizeErrorExcerpt } from "./inprocess-reviewer.ts";
import { redactedLine } from "./agents-protocol.ts";

export type ExternalReviewerHarness = "agy" | "claude" | "claude-code" | "codex";

/**
 * One external review harness's bounded posture (S2). This table is the single
 * place a harness is enabled for review: a kind without an entry is refused
 * before materialize (EXTERNAL_REVIEWER_HARNESS_KINDS derives from these
 * keys), so a future external harness must declare how it stays read-only and
 * how its skills resolve before RDD can use it.
 */
export interface ExternalReviewerPosture {
	readonly command: string;
	/** Human-readable read-only guarantee, pinned by tests. */
	readonly readOnly: string;
	/** How the harness resolves the skills/tools catalog under this invocation. */
	readonly skills: string;
	readonly args: (model: string, prompt: Buffer) => string[];
}

const claudePosture: ExternalReviewerPosture = {
	command: "claude",
	// Bounded read-only review tools plus skills: --tools removes every other
	// built-in (no Bash/Edit/Write/NotebookEdit/WebFetch) and --allowed-tools
	// pre-approves the four that remain in headless mode; --setting-sources
	// loads the user/project skills catalog.
	readOnly: "--tools Read,Grep,Glob,Skill; no permission-mode or accept-edits grant",
	skills: "--setting-sources user,project resolves user, project and plugin skills",
	args: (model) => [
		"-p", "--output-format", "text",
		"--tools", "Read,Grep,Glob,Skill",
		"--allowed-tools", "Read,Grep,Glob,Skill",
		"--setting-sources", "user,project",
		...(model.length > 0 ? ["--model", model] : []),
	],
};

export const EXTERNAL_REVIEWER_POSTURES: Readonly<Record<string, ExternalReviewerPosture>> = Object.freeze({
	claude: claudePosture,
	"claude-code": claudePosture,
	codex: {
		command: "codex",
		readOnly: "--sandbox read-only; review prompts carried on stdin only",
		skills: "reads AGENTS.md and repository docs from the candidate cwd; no skills flag in exec mode",
		args: (model) => ["exec", "--skip-git-repo-check", "--sandbox", "read-only", ...(model.length > 0 ? ["-m", model] : [])],
	},
	agy: {
		command: "agy",
		readOnly: "--mode plan with no accept-edits or dangerously-skip-permissions",
		skills: "print mode resolves skills unless --disable-slash-commands is passed",
		// The prompt is --print's value (bare --print swallows the next flag).
		args: (model, prompt) => [
			`--print=${prompt.toString("utf8")}`, "--output-format", "text", "--mode", "plan",
			...(model.length > 0 ? ["--model", model] : []),
		],
	},
});

/** The harness kinds a review slot may run on externally: only those with a declared posture. */
export const EXTERNAL_REVIEWER_HARNESS_KINDS: ReadonlySet<string> = new Set(Object.keys(EXTERNAL_REVIEWER_POSTURES));

export const EXTERNAL_REVIEWER_FAILURE = {
	LAUNCH_FAILED: "launch-failed",
	FAILED: "failed",
	TIMED_OUT: "timed-out",
	ABORTED: "aborted",
	EMPTY_OUTPUT: "empty-output",
	OUTPUT_TOO_LARGE: "output-too-large",
} as const;
export type ExternalReviewerFailureCode = (typeof EXTERNAL_REVIEWER_FAILURE)[keyof typeof EXTERNAL_REVIEWER_FAILURE];

/** One resolved external lane: the harness CLI to spawn and the model alias to pass it. */
export interface ExternalReviewerLane {
	readonly launcher: ExternalReviewerHarness;
	readonly model: string;
}

export interface ExternalReviewerRequest {
	/** The harness CLI to run; one of EXTERNAL_REVIEWER_HARNESS_KINDS. */
	readonly launcher: string;
	/** The user-owned model alias, passed verbatim as the harness's --model. */
	readonly model: string;
	/** e.g. "review-risk" — names the routing key in refusal messages. */
	readonly routingKey: string;
	/** The exact provider-materialized prompt bytes, written to stdin verbatim. */
	readonly prompt: Buffer;
	readonly cwd: string;
	/** Forwarded verbatim: the external CLI authenticates through its own state in this environment. */
	readonly env: NodeJS.ProcessEnv;
	/** The relay's reviewer bound (the same piTimeoutMs the in-process lane is measured against). */
	readonly timeoutMs: number;
	readonly signal?: AbortSignal;
	/** Test seam; production leaves it unset. */
	readonly spawn?: ExternalSpawn;
}

export type ExternalReviewerOutcome =
	| { readonly kind: "text"; readonly text: string; readonly evidence: Record<string, unknown> }
	| { readonly kind: "refused"; readonly code: ExternalReviewerFailureCode; readonly message: string; readonly evidence: Record<string, unknown> };

// Same grace the fallback lane allows a SIGTERM'd CLI before SIGKILL
// (lib/external-attempt.ts KILL_GRACE_MS; kept local to avoid widening that
// module's surface).
const KILL_GRACE_MS = 5_000;
const STDERR_EXCERPT_MAX_CHARS = 512;

const defaultSpawn: ExternalSpawn = (command, args, options) =>
	spawn(command, args, { cwd: options.cwd, env: options.env, shell: false, stdio: ["pipe", "pipe", "pipe"] });

/**
 * The headless, read-only invocation for one harness kind, ported from the
 * fallback lane's launchers (lib/external-attempt.ts#attemptInvocation) with
 * every file-edit grant removed. The prompt rides stdin for every kind; agy
 * additionally needs it as `--print`'s value, because bare `--print` swallows
 * the next flag — which also means an agy reviewer on a prompt larger than
 * the OS argv limit fails honestly as a launch failure instead of being
 * truncated.
 */
export function externalReviewerInvocation(launcher: string, model: string, prompt: Buffer): { command: string; args: string[] } {
	const posture = EXTERNAL_REVIEWER_POSTURES[launcher];
	if (posture === undefined) throw new Error(`"${launcher}" is not an external review harness kind`);
	return { command: posture.command, args: posture.args(model, prompt) };
}

/**
 * Lane selection (S1), ordered:
 *   a. an explicit `harness/model` ref whose harness is a known kind always
 *      takes the external lane — the user named the harness;
 *   b. a bare alias (anything the in-process "provider/id" shape would
 *      reject) takes the external lane when the role's agent definition
 *      declares an external launcher;
 *   c/d. everything else returns undefined and keeps today's behavior: the
 *      in-process registry path, including its typed refusals.
 */
export function resolveExternalReviewerLane(selection: string | undefined, resolveLauncher: (() => string | undefined) | undefined): ExternalReviewerLane | undefined {
	if (typeof selection !== "string" || selection.length === 0) return undefined;
	const separatorIndex = selection.indexOf("/");
	if (separatorIndex > 0 && separatorIndex < selection.length - 1) {
		const harness = selection.slice(0, separatorIndex);
		const model = selection.slice(separatorIndex + 1);
		// (a) An explicit harness ref wins before any registry lookup, exactly
		// as the fallback lane classifies it. An empty model stays fail-closed:
		// it can neither run externally nor resolve in-process.
		if (EXTERNAL_REVIEWER_HARNESS_KINDS.has(harness) && model.length > 0) {
			return { launcher: harness as ExternalReviewerHarness, model };
		}
		// (c) A provider/id selection stays in-process; the registry owns its
		// resolution and its refusals.
		return undefined;
	}
	// (b) A bare alias: the launcher must come from the role's agent
	// definition. Any selection still carrying a slash (an unresolvable or
	// malformed provider/id) is not an alias and falls through to today's
	// typed refusal.
	if (selection.includes("/")) return undefined;
	const launcher = resolveLauncher?.();
	if (launcher === undefined || !EXTERNAL_REVIEWER_HARNESS_KINDS.has(launcher)) return undefined;
	return { launcher: launcher as ExternalReviewerHarness, model: selection };
}

/**
 * Runs one external reviewer completion: spawns the harness CLI headlessly in
 * `cwd`, writes the prompt bytes to stdin, and resolves with the CLI's final
 * stdout text or a typed refusal. The timeout SIGTERMs first and SIGKILLs
 * after a short grace; a caller abort kills the child and resolves ABORTED.
 * Never throws after spawn — every failure is a refused outcome.
 */
export async function runExternalReviewer(request: ExternalReviewerRequest, deps: { spawn?: ExternalSpawn } = {}): Promise<ExternalReviewerOutcome> {
	const startedAt = Date.now();
	const baseEvidence: Record<string, unknown> = { launcher: request.launcher, model: request.model, routingKey: request.routingKey, timeoutMs: request.timeoutMs };
	const timedEvidence = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ ...baseEvidence, elapsedMs: Date.now() - startedAt, ...extra });
	const refuse = (code: ExternalReviewerFailureCode, message: string, extra: Record<string, unknown> = {}): ExternalReviewerOutcome =>
		({ kind: "refused", code, message, evidence: timedEvidence(extra) });
	let invocation: { command: string; args: string[] };
	try {
		invocation = externalReviewerInvocation(request.launcher, request.model, request.prompt);
	} catch (error) {
		return refuse(EXTERNAL_REVIEWER_FAILURE.LAUNCH_FAILED, `the external reviewer lane for ${request.routingKey} is misconfigured: ${sanitizeErrorExcerpt(error)}`);
	}
	const spawnFn = deps.spawn ?? request.spawn ?? defaultSpawn;
	return await new Promise<ExternalReviewerOutcome>((resolve) => {
		let child: ExternalProcess;
		try {
			child = spawnFn(invocation.command, invocation.args, { cwd: request.cwd, env: request.env });
		} catch (error) {
			resolve(refuse(EXTERNAL_REVIEWER_FAILURE.LAUNCH_FAILED, `the external ${request.launcher} reviewer for ${request.routingKey} could not start: ${sanitizeErrorExcerpt(error)}`));
			return;
		}
		let launchError: Error | undefined;
		let timedOut = false;
		let aborted = false;
		let tooLarge = false;
		let settled = false;
		let exitCode: number | null | undefined;
		let exitSignal: NodeJS.Signals | null | undefined;
		const stdout: Buffer[] = [];
		let stdoutBytes = 0;
		const stderr: Buffer[] = [];
		let escalate: NodeJS.Timeout | undefined;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
			// The SIGKILL escalation only ever arms once the SIGTERM went out.
			escalate = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
			escalate.unref?.();
		}, request.timeoutMs);
		timer.unref?.();
		const onAbort = () => {
			if (settled) return;
			aborted = true;
			child.kill("SIGTERM");
		};
		request.signal?.addEventListener("abort", onAbort, { once: true });
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (escalate !== undefined) clearTimeout(escalate);
			request.signal?.removeEventListener("abort", onAbort);
			const elapsedEvidence = timedEvidence({ ...(exitCode === undefined ? {} : { exitCode }) });
			if (launchError !== undefined) {
				resolve(refuse(EXTERNAL_REVIEWER_FAILURE.LAUNCH_FAILED, `the external ${request.launcher} reviewer for ${request.routingKey} could not start: ${sanitizeErrorExcerpt(launchError)}`));
				return;
			}
			if (aborted) {
				resolve(refuse(EXTERNAL_REVIEWER_FAILURE.ABORTED, `the external ${request.launcher} reviewer for ${request.routingKey} was aborted by the caller.`));
				return;
			}
			if (timedOut) {
				resolve(refuse(EXTERNAL_REVIEWER_FAILURE.TIMED_OUT, `the external ${request.launcher} reviewer for ${request.routingKey} exceeded its ${request.timeoutMs}ms bound (aborted after ${elapsedEvidence.elapsedMs}ms).`));
				return;
			}
			if (tooLarge) {
				resolve(refuse(EXTERNAL_REVIEWER_FAILURE.OUTPUT_TOO_LARGE, `the external ${request.launcher} reviewer for ${request.routingKey} exceeded the ${INPROCESS_REVIEWER_OUTPUT_MAX_BYTES}-byte reviewer output bound.`));
				return;
			}
			const stderrText = Buffer.concat(stderr).toString("utf8").trim();
			if (exitCode === null && exitSignal !== undefined && exitSignal !== null) {
				resolve(refuse(EXTERNAL_REVIEWER_FAILURE.FAILED, `the external ${request.launcher} reviewer for ${request.routingKey} was terminated by ${exitSignal}.${stderrText ? ` ${redactedLine(stderrText, STDERR_EXCERPT_MAX_CHARS)}` : ""}`, { exitSignal }));
				return;
			}
			if (exitCode !== 0) {
				resolve(refuse(EXTERNAL_REVIEWER_FAILURE.FAILED, `the external ${request.launcher} reviewer for ${request.routingKey} exited with code ${exitCode}.${stderrText ? ` ${redactedLine(stderrText, STDERR_EXCERPT_MAX_CHARS)}` : ""}`, { exitCode }));
				return;
			}
			const text = Buffer.concat(stdout).toString("utf8").trim();
			if (text.length === 0) {
				resolve(refuse(EXTERNAL_REVIEWER_FAILURE.EMPTY_OUTPUT, `the external ${request.launcher} reviewer for ${request.routingKey} produced no output.`));
				return;
			}
			resolve({ kind: "text", text, evidence: elapsedEvidence });
		};
		// A child that exits before reading stdin must not surface an EPIPE here.
		child.stdin?.on?.("error", () => undefined);
		child.stdin?.write?.(request.prompt);
		child.stdin?.end?.();
		child.stdout?.on?.("data", (chunk: Buffer) => {
			if (tooLarge || settled) return;
			stdoutBytes += chunk.length;
			if (stdoutBytes > INPROCESS_REVIEWER_OUTPUT_MAX_BYTES) {
				tooLarge = true;
				child.kill("SIGTERM");
				return;
			}
			stdout.push(chunk);
		});
		child.stderr?.on?.("data", (chunk: Buffer) => stderr.push(chunk));
		// 'close', not 'exit': close fires after the stdio streams flush, so the
		// final output bytes are never lost to the exit race.
		child.on("close", (code, signal) => {
			exitCode = code;
			exitSignal = signal;
			finish();
		});
		child.on("error", (error) => {
			launchError = error;
			finish();
		});
	});
}
