import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { HARNESS_KINDS, isHarnessRef, runExternalAttempt, type ExternalProcess } from "../lib/external-attempt.ts";

// Cross-runtime fallback (S5): harness-kind classification and the headless
// CLI invocation table. A fake spawn records argv; the prompt flows through
// stdin (and `--print` for agy), the timeout kills, and exit codes map.

interface FakeAttempt {
	proc: ExternalProcess;
	stdinChunks: string[];
	signals: string[];
	writeStdout(text: string): void;
	writeStderr(text: string): void;
	close(code: number | null, signal?: NodeJS.Signals | null): void;
	fail(error: Error): void;
}

function fakeAttempt(): FakeAttempt {
	const emitter = new EventEmitter();
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const stdinChunks: string[] = [];
	const signals: string[] = [];
	stdin.on("data", (chunk: Buffer) => stdinChunks.push(chunk.toString()));
	const proc: ExternalProcess = {
		stdin,
		stdout,
		stderr,
		kill: (signal) => {
			signals.push(String(signal ?? "SIGTERM"));
			return true;
		},
		on: ((event: string, listener: (...args: unknown[]) => void) => {
			emitter.on(event, listener);
			return proc;
		}) as ExternalProcess["on"],
	};
	return {
		proc,
		stdinChunks,
		signals,
		writeStdout: (text) => stdout.write(text),
		writeStderr: (text) => stderr.write(text),
		close: (code, signal = null) => emitter.emit("close", code, signal),
		fail: (error) => emitter.emit("error", error),
	};
}

function attemptOptions(overrides: Partial<Parameters<typeof runExternalAttempt>[0]> = {}): Parameters<typeof runExternalAttempt>[0] {
	return { agentName: "explore", taskPrompt: "Map the repo", cwd: "/repo", modelRef: "agy/gemini-4-neon-high", ...overrides };
}

test("harness kinds are exactly agy, claude, claude-code and codex; Pi providers and bare ids are never harness refs", () => {
	assert.deepEqual([...HARNESS_KINDS].sort(), ["agy", "claude", "claude-code", "codex"]);
	for (const ref of ["agy/gemini-4-neon-high", "claude/opus", "claude-code/opus", "codex/o4-mini"]) assert.equal(isHarnessRef(ref), true, ref);
	for (const ref of ["nan/glm5.4", "openai-codex/gpt-6.2-sol", "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free", "nvidia/nvidia/nemotron-3-ultra-550b-a55b", "opus", "codex-test/m"]) {
		assert.equal(isHarnessRef(ref), false, ref);
	}
});

test("agy takes the prompt as --print's value with accept-edits posture; the prompt also reaches stdin", async () => {
	const fake = fakeAttempt();
	const spawned: Array<{ command: string; args: string[]; cwd: string }> = [];
	const done = runExternalAttempt(attemptOptions({ modelRef: "agy/gemini-4-neon-high", thinking: "high", spawn: (command, args, options) => {
		spawned.push({ command, args, cwd: options.cwd });
		return fake.proc;
	} }));
	fake.writeStdout("mapped it");
	await new Promise((resolve) => setImmediate(resolve));
	fake.close(0);
	const result = await done;
	assert.deepEqual(spawned, [{ command: "agy", args: [`--print=# Task\n\nMap the repo`, "--output-format", "text", "--model", "gemini-4-neon-high", "--effort", "high", "--mode", "accept-edits", "--dangerously-skip-permissions"], cwd: "/repo" }]);
	assert.equal(result.exitCode, 0);
	assert.equal(result.output, "mapped it");
	assert.equal(result.timedOut, false);
	assert.equal(fake.stdinChunks.join(""), "# Task\n\nMap the repo", "long prompts ride stdin too, never argv limits alone");
});

test("claude runs headless with acceptEdits and the model flag; the legacy claude-code spelling maps to the claude CLI", async () => {
	const fake = fakeAttempt();
	const spawned: Array<{ command: string; args: string[] }> = [];
	const done = runExternalAttempt(attemptOptions({ modelRef: "claude-code/opus", spawn: (command, args) => {
		spawned.push({ command, args });
		return fake.proc;
	} }));
	fake.writeStdout("done");
	await new Promise((resolve) => setImmediate(resolve));
	fake.close(0);
	const result = await done;
	assert.deepEqual(spawned, [{ command: "claude", args: ["-p", "--output-format", "text", "--permission-mode", "acceptEdits", "--model", "opus"] }]);
	assert.equal(result.output, "done");
	assert.equal(fake.stdinChunks.join(""), "# Task\n\nMap the repo");
});

test("codex execs with the workspace sandbox, the model, and the thinking level as reasoning effort", async () => {
	const fake = fakeAttempt();
	const spawned: Array<{ command: string; args: string[] }> = [];
	const done = runExternalAttempt(attemptOptions({ modelRef: "codex/gpt-6.2-sol", thinking: "medium", spawn: (command, args) => {
		spawned.push({ command, args });
		return fake.proc;
	} }));
	fake.writeStdout("patched");
	await new Promise((resolve) => setImmediate(resolve));
	fake.close(0);
	const result = await done;
	assert.deepEqual(spawned, [{ command: "codex", args: ["exec", "--skip-git-repo-check", "--sandbox", "workspace-write", "-m", "gpt-6.2-sol", "-c", 'model_reasoning_effort="medium"'] }]);
	assert.equal(result.exitCode, 0);
	assert.equal(result.output, "patched");
});

test("a nonzero exit maps to exitCode with stdout and a stderr section; instructions land under their own heading", async () => {
	const fake = fakeAttempt();
	const done = runExternalAttempt(attemptOptions({ modelRef: "claude/opus", instructions: "Read-only: report findings.", spawn: () => fake.proc }));
	fake.writeStdout("partial");
	fake.writeStderr("boom");
	await new Promise((resolve) => setImmediate(resolve));
	fake.close(3);
	const result = await done;
	assert.equal(result.exitCode, 3);
	assert.equal(result.output, "partial\n--- stderr ---\nboom");
	assert.equal(fake.stdinChunks.join(""), "# Task\n\nMap the repo\n\n# Instructions\n\nRead-only: report findings.");
});

test("a spawn error resolves with a null exit code and the error as output", async () => {
	const fake = fakeAttempt();
	const done = runExternalAttempt(attemptOptions({ modelRef: "codex/gpt-6.2-sol", spawn: () => fake.proc }));
	fake.fail(new Error("spawn codex ENOENT"));
	const result = await done;
	assert.equal(result.exitCode, null);
	assert.equal(result.output, "--- stderr ---\nspawn failed: spawn codex ENOENT");
	assert.equal(result.timedOut, false);
});

test("an attempt past its timeout is killed: SIGTERM first, SIGKILL when it stays", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const fake = fakeAttempt();
	let spawnCalls = 0;
	const done = runExternalAttempt(attemptOptions({ modelRef: "agy/gemini-4-neon-high", timeoutMs: 1_000, spawn: () => {
		spawnCalls += 1;
		return fake.proc;
	} }));
	t.mock.timers.tick(1_000);
	assert.deepEqual(fake.signals, ["SIGTERM"]);
	t.mock.timers.tick(5_000);
	assert.deepEqual(fake.signals, ["SIGTERM", "SIGKILL"]);
	fake.close(null, "SIGKILL");
	const result = await done;
	assert.equal(spawnCalls, 1);
	assert.equal(result.exitCode, null);
	assert.equal(result.timedOut, true);
	assert.match(result.output, /timed out after 1s/);
});

test("an empty run without stderr still reports a usable output line", async () => {
	const fake = fakeAttempt();
	const done = runExternalAttempt(attemptOptions({ modelRef: "claude/opus", spawn: () => fake.proc }));
	await new Promise((resolve) => setImmediate(resolve));
	fake.close(0);
	const result = await done;
	assert.equal(result.output, "(no output)");
});

test("a non-harness ref is rejected before any spawn", async () => {
	await assert.rejects(runExternalAttempt(attemptOptions({ modelRef: "nan/glm5.4", spawn: () => {
		throw new Error("must not spawn");
	} })), /not an external harness model ref/);
});
