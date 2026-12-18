// Headless external harness attempts for cross-runtime fallback steps (S5).
// When a fallback chain names an external harness model (`agy/...`,
// `claude/...`, `codex/...`), Pi cannot run it as a `pi --mode rpc` child:
// instead the runner re-runs the task from the start on that runtime as one
// headless CLI invocation and, on exit 0, its output becomes the task result.
// The flag tables are ported from the user extension's launchers
// (`~/.pi/agent/extensions/external-subagent/launchers.ts`); the prompt is
// passed on stdin — argv keeps only flags — and for `agy`, whose `--print`
// takes the prompt as its value, additionally in argv.

import { spawn } from "node:child_process";

/**
 * External harness kinds a model ref's provider may name. `openai-codex` is a
 * Pi provider, not a harness kind, despite the shared "codex" substring; a
 * bare model id with no `provider/` prefix is never a harness ref.
 */
export const HARNESS_KINDS: ReadonlySet<string> = new Set(["agy", "claude", "claude-code", "codex"]);

/** How long one external attempt may run before it is killed. */
export const EXTERNAL_ATTEMPT_TIMEOUT_MS = 30 * 60_000;
/** How long a SIGTERM'd attempt has to leave before SIGKILL. */
const KILL_GRACE_MS = 5_000;
/** UTF-8 bytes; a longer stdout is cut with a truncation marker. */
const MAX_OUTPUT_BYTES = 200_000;

/** Whether a `harness/model` ref names an external harness kind (S5). */
export function isHarnessRef(modelRef: string): boolean {
	const slash = modelRef.indexOf("/");
	if (slash <= 0) return false;
	return HARNESS_KINDS.has(modelRef.slice(0, slash));
}

/** The process one attempt spawns. Real `child_process` children satisfy this. */
export interface ExternalProcess {
	stdin: NodeJS.WritableStream | null;
	stdout: NodeJS.ReadableStream | null;
	stderr: NodeJS.ReadableStream | null | undefined;
	kill(signal?: NodeJS.Signals): boolean;
	on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
}

export type ExternalSpawn = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ExternalProcess;

export interface ExternalAttemptOptions {
	/** The agent whose chain fell through to this runtime; identifies the attempt. */
	agentName: string;
	/** The original task prompt of this child; the runtime re-runs it from the start. */
	taskPrompt: string;
	/** Extra role instructions appended under their own heading, when given. */
	instructions?: string;
	cwd: string;
	/** A `harness/model` ref, e.g. `agy/gemini-4-neon-high`. */
	modelRef: string;
	/** Forwarded as the harness's reasoning effort (`codex -c`, `agy --effort`); claude has no effort flag. */
	thinking?: string;
	timeoutMs?: number;
	spawn?: ExternalSpawn;
}

export interface ExternalAttemptResult {
	/** The CLI's exit code, or null when it never ran (spawn error) or was killed. */
	exitCode: number | null;
	/** stdout, plus stderr under a marker, plus timeout/truncation markers, trimmed. */
	output: string;
	timedOut: boolean;
}

const defaultSpawn: ExternalSpawn = (command, args, options) =>
	spawn(command, args, { cwd: options.cwd, env: options.env, shell: false, stdio: ["pipe", "pipe", "pipe"] });

function attemptPrompt(options: ExternalAttemptOptions): string {
	const sections = [`# Task`, options.taskPrompt.trim()];
	if (options.instructions?.trim()) sections.push(`# Instructions`, options.instructions.trim());
	return sections.join("\n\n");
}

/**
 * The CLI invocation for one harness kind, ported from the extension's
 * launchers. The prompt is written to stdin for every kind; `agy` also needs
 * it as `--print`'s value, because bare `--print` swallows the next flag.
 */
function attemptInvocation(modelRef: string, thinking: string | undefined, prompt: string): { command: string; args: string[] } {
	const slash = modelRef.indexOf("/");
	const kind = modelRef.slice(0, slash);
	const model = modelRef.slice(slash + 1);
	switch (kind) {
		case "claude":
		case "claude-code": {
			// Headless has no prompt to approve edits; acceptEdits authorizes file
			// edits while Bash still requires its own permission.
			const args = ["-p", "--output-format", "text", "--permission-mode", "acceptEdits"];
			if (model) args.push("--model", model);
			return { command: "claude", args };
		}
		case "codex": {
			const args = ["exec", "--skip-git-repo-check", "--sandbox", "workspace-write", "-m", model];
			if (thinking) args.push("-c", `model_reasoning_effort="${thinking}"`);
			return { command: "codex", args };
		}
		case "agy": {
			const args = [`--print=${prompt}`, "--output-format", "text"];
			if (model) args.push("--model", model);
			if (thinking) args.push("--effort", thinking);
			args.push("--mode", "accept-edits", "--dangerously-skip-permissions");
			return { command: "agy", args };
		}
		default:
			throw new Error(`"${modelRef}" is not an external harness model ref`);
	}
}

/**
 * Runs one headless external attempt: spawns the harness CLI in `cwd`, writes
 * the prompt to stdin, and resolves with its exit code, capped output, and
 * whether the timeout killed it. A spawn error resolves with exitCode null
 * and the error text as output; it never throws to the caller after spawn.
 */
export async function runExternalAttempt(options: ExternalAttemptOptions): Promise<ExternalAttemptResult> {
	const prompt = attemptPrompt(options);
	const { command, args } = attemptInvocation(options.modelRef, options.thinking, prompt);
	const spawnFn = options.spawn ?? defaultSpawn;
	const timeoutMs = options.timeoutMs ?? EXTERNAL_ATTEMPT_TIMEOUT_MS;
	return new Promise<ExternalAttemptResult>((resolve) => {
		let stdout = "";
		let stderr = "";
		let truncated = false;
		let timedOut = false;
		let settled = false;

		const proc = spawnFn(command, args, { cwd: options.cwd, env: { ...process.env } });
		// A child that exits before reading stdin (quota/auth errors, shims) must
		// not surface an unhandled EPIPE on our write.
		proc.stdin?.on?.("error", () => {});
		proc.stdin?.write?.(prompt);
		proc.stdin?.end?.();

		const timer = setTimeout(() => {
			timedOut = true;
			proc.kill("SIGTERM");
			setTimeout(() => proc.kill("SIGKILL"), KILL_GRACE_MS);
		}, timeoutMs);

		// 'close', not 'exit': close fires after the stdio streams flush, so the
		// final output bytes are never lost to the exit race.
		proc.on("close", finish);
		proc.on("error", (error) => {
			stderr += `spawn failed: ${error.message}`;
			stdout = "";
			finish(null);
		});

		const append = (chunk: Buffer | string) => {
			if (stdout.length >= MAX_OUTPUT_BYTES) return;
			stdout += chunk.toString("utf8");
			if (stdout.length >= MAX_OUTPUT_BYTES) {
				stdout = stdout.slice(0, MAX_OUTPUT_BYTES);
				truncated = true;
			}
		};
		proc.stdout?.on?.("data", append);
		proc.stderr?.on?.("data", (chunk: Buffer | string) => {
			stderr += chunk.toString("utf8");
		});

		function finish(exitCode: number | null): void {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			let output = stdout;
			if (stderr.trim()) output += (output ? "\n" : "") + `--- stderr ---\n${stderr.trim()}`;
			if (timedOut) output += `\n--- timed out after ${Math.round(timeoutMs / 1000)}s (SIGTERM) ---`;
			if (truncated) output += `\n--- output truncated at ${MAX_OUTPUT_BYTES} bytes ---`;
			resolve({ exitCode, output: output.trim() || "(no output)", timedOut });
		}
	});
}
