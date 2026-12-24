import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
// Fork-local external review lane (odd/tasks/review-external-lane.md S1–S5):
// the native Pi host relay runs a review slot through an external harness CLI
// (claude/claude-code/agy/codex) when the role's routing names an external
// model, instead of refusing it as a malformed "provider/id" selection.
import { __testing } from "../extensions/gentle-ai.ts";
import { EXTERNAL_REVIEWER_FAILURE, EXTERNAL_REVIEWER_HARNESS_KINDS, EXTERNAL_REVIEWER_POSTURES, externalReviewerInvocation, resolveExternalReviewerLane, runExternalReviewer, type ExternalReviewerRequest } from "../lib/review-external-reviewer.ts";
import type { ExternalProcess } from "../lib/external-attempt.ts";
import {
	REVIEW_HOST_RELAY_FAILURE,
	prepareReviewHostRelaySlot,
	type ReviewHostRelayPreparedResult,
	type ReviewHostRelayRequest,
} from "../lib/review-host-relay.ts";
import type { InProcessReviewerRegistry } from "../lib/inprocess-reviewer.ts";
import { GENTLE_PI_REVIEW_RELAY_CONTRACT_ENV } from "../lib/review-relay-contract.ts";
import { type NativeReviewCli } from "../lib/native-review-cli.ts";
import type { ReviewCaptureSubmissionV1, ReviewCollectInputV3, ReviewStatusV3 } from "../lib/review-integration-v2.ts";

// ---------------------------------------------------------------------------
// Fake spawn harness (same idiom as tests/external-attempt.test.ts).
// ---------------------------------------------------------------------------

interface FakeReviewer {
	proc: ExternalProcess;
	stdinChunks: Buffer[];
	signals: string[];
	writeStdout(chunk: Buffer | string): void;
	writeStderr(chunk: Buffer | string): void;
	close(code: number | null, signal?: NodeJS.Signals | null): void;
	fail(error: Error): void;
}

function fakeReviewer(): FakeReviewer {
	const emitter = new EventEmitter();
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const stdinChunks: Buffer[] = [];
	const signals: string[] = [];
	stdin.on("data", (chunk: Buffer) => stdinChunks.push(chunk));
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
		writeStdout: (chunk) => stdout.write(chunk),
		writeStderr: (chunk) => stderr.write(chunk),
		close: (code, signal = null) => emitter.emit("close", code, signal),
		fail: (error) => emitter.emit("error", error),
	};
}

// Binary-unsafe prompt bytes: the external reviewer must receive the exact
// provider-materialized bytes on stdin, verbatim.
const PROMPT_BYTES = Buffer.concat([
	Buffer.from('GENTLE_AI_REVIEW_BINDING {"lineage":"ext-1"}\r\n"quotes" \\backslash é🎉\n', "utf8"),
	Buffer.from([0x00, 0x01, 0x07, 0xff, 0xfe, 0x00]),
]);

function reviewerRequest(overrides: Partial<ExternalReviewerRequest> = {}): ExternalReviewerRequest {
	return {
		launcher: "claude",
		model: "opus",
		routingKey: "review-risk",
		prompt: PROMPT_BYTES,
		cwd: "/repo",
		env: { CLAUDE_CONFIG_DIR: "/isolated" },
		timeoutMs: 60_000,
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// S2: the external runner invocation table — headless, read-only per harness.
// ---------------------------------------------------------------------------

test("claude runs headless text-only with the model flag and never grants edit permissions", () => {
	for (const launcher of ["claude", "claude-code"] as const) {
		const invocation = externalReviewerInvocation(launcher, "opus", PROMPT_BYTES);
		assert.equal(invocation.command, "claude");
		assert.deepEqual(invocation.args, ["-p", "--output-format", "text", "--tools", "Read,Grep,Glob,Skill", "--allowed-tools", "Read,Grep,Glob,Skill", "--setting-sources", "user,project", "--model", "opus"]);
		assert.ok(!invocation.args.includes("acceptEdits"), "reviewers stay read-only: no acceptEdits");
		assert.ok(!invocation.args.some((arg) => arg.includes("permission-mode")), "no permission-mode flag at all");
		const tools = invocation.args[invocation.args.indexOf("--tools") + 1].split(",");
		assert.deepEqual(tools.sort(), ["Glob", "Grep", "Read", "Skill"], "only read-only tools plus skills, never Bash/Edit/Write");
	}
});

test("codex execs with a read-only sandbox and the model flag", () => {
	const invocation = externalReviewerInvocation("codex", "gpt-6.2-sol", PROMPT_BYTES);
	assert.equal(invocation.command, "codex");
	assert.deepEqual(invocation.args, ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "-m", "gpt-6.2-sol"]);
	assert.ok(!invocation.args.some((arg) => arg.includes("workspace-write")), "reviewers never write");
});

test("agy takes the prompt as --print's value without accept-edits or skip-permissions", () => {
	const invocation = externalReviewerInvocation("agy", "gemini-4-neon-high", PROMPT_BYTES);
	assert.equal(invocation.command, "agy");
	assert.deepEqual(invocation.args, [`--print=${PROMPT_BYTES.toString("utf8")}`, "--output-format", "text", "--mode", "plan", "--model", "gemini-4-neon-high"]);
	assert.ok(!invocation.args.some((arg) => arg.includes("accept-edits")), "no accept-edits mode");
	assert.ok(!invocation.args.some((arg) => arg.includes("dangerously-skip-permissions")), "no dangerous skip");
});

test("an unknown launcher throws instead of inventing an invocation", () => {
	assert.throws(() => externalReviewerInvocation("codex-test", "m", PROMPT_BYTES), /not an external review harness kind/);
});

test("every declared harness posture is bounded read-only with skills and enables only declared kinds", () => {
	// Future external harnesses must add a posture entry; this loop then pins it.
	const kinds = Object.keys(EXTERNAL_REVIEWER_POSTURES).sort();
	assert.deepEqual([...EXTERNAL_REVIEWER_HARNESS_KINDS].sort(), kinds);
	for (const kind of kinds) {
		const posture = EXTERNAL_REVIEWER_POSTURES[kind];
		assert.ok(posture.readOnly.length > 0, `${kind} declares its read-only guarantee`);
		assert.ok(posture.skills.length > 0, `${kind} declares how skills resolve`);
		const invocation = externalReviewerInvocation(kind, "some-model", PROMPT_BYTES);
		assert.equal(invocation.command, posture.command);
		const joined = invocation.args.join(" ");
		for (const forbidden of ["acceptEdits", "accept-edits", "dangerously-skip-permissions", "workspace-write", "--permission-mode"]) {
			assert.ok(!joined.includes(forbidden), `${kind} never grants ${forbidden}`);
		}
		assert.ok(invocation.args.includes("some-model"), `${kind} passes the chosen model alias verbatim`);
	}
});

// ---------------------------------------------------------------------------
// S2: the external runner outcome mapping.
// ---------------------------------------------------------------------------

test("the claude reviewer receives the exact prompt bytes on stdin in the request cwd and env", async () => {
	const fake = fakeReviewer();
	const spawned: Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
	const done = runExternalReviewer(reviewerRequest(), { spawn: (command, args, options) => {
		spawned.push({ command, args, cwd: options.cwd, env: options.env });
		return fake.proc;
	} });
	fake.writeStdout(`{"findings":[]}\n`);
	await new Promise((resolve) => setImmediate(resolve));
	fake.close(0);
	const outcome = await done;
	assert.deepEqual(spawned, [{ command: "claude", args: ["-p", "--output-format", "text", "--tools", "Read,Grep,Glob,Skill", "--allowed-tools", "Read,Grep,Glob,Skill", "--setting-sources", "user,project", "--model", "opus"], cwd: "/repo", env: { CLAUDE_CONFIG_DIR: "/isolated" } }]);
	assert.deepEqual(fake.stdinChunks.map((chunk) => Buffer.from(chunk)), [PROMPT_BYTES], "the provider-materialized prompt bytes ride stdin verbatim");
	assert.deepEqual(outcome, {
		kind: "text",
		text: '{"findings":[]}',
		evidence: { launcher: "claude", model: "opus", routingKey: "review-risk", timeoutMs: 60_000, exitCode: 0, elapsedMs: outcome.kind === "text" ? outcome.evidence.elapsedMs : undefined },
	});
	assert.equal(typeof (outcome.kind === "text" ? outcome.evidence.elapsedMs : undefined), "number");
});

test("a non-zero exit maps to a failed refusal carrying the exit code and a stderr excerpt", async () => {
	const fake = fakeReviewer();
	const done = runExternalReviewer(reviewerRequest(), { spawn: () => fake.proc });
	fake.writeStderr("boom: quota exhausted\n");
	await new Promise((resolve) => setImmediate(resolve));
	fake.close(3);
	const outcome = await done;
	assert.equal(outcome.kind, "refused");
	assert.equal(outcome.kind === "refused" ? outcome.code : "", EXTERNAL_REVIEWER_FAILURE.FAILED);
	assert.match(outcome.kind === "refused" ? outcome.message : "", /exited with code 3/);
	assert.match(outcome.kind === "refused" ? outcome.message : "", /boom: quota exhausted/);
	assert.equal(outcome.kind === "refused" ? outcome.evidence.exitCode : undefined, 3);
	assert.equal(typeof (outcome.kind === "refused" ? outcome.evidence.elapsedMs : undefined), "number");
	assert.equal(outcome.kind === "refused" ? outcome.evidence.timeoutMs : undefined, 60_000);
});

test("a spawn failure maps to a launch-failed refusal", async () => {
	const outcome = await runExternalReviewer(reviewerRequest(), { spawn: () => { throw new Error("ENOENT: claude not found"); } });
	assert.equal(outcome.kind, "refused");
	assert.equal(outcome.kind === "refused" ? outcome.code : "", EXTERNAL_REVIEWER_FAILURE.LAUNCH_FAILED);
	assert.match(outcome.kind === "refused" ? outcome.message : "", /claude not found/);
});

test("an asynchronous spawn error maps to a launch-failed refusal", async () => {
	const fake = fakeReviewer();
	const done = runExternalReviewer(reviewerRequest(), { spawn: () => fake.proc });
	fake.fail(new Error("spawn ENOENT"));
	const outcome = await done;
	assert.equal(outcome.kind, "refused");
	assert.equal(outcome.kind === "refused" ? outcome.code : "", EXTERNAL_REVIEWER_FAILURE.LAUNCH_FAILED);
	assert.match(outcome.kind === "refused" ? outcome.message : "", /spawn ENOENT/);
});

test("empty stdout maps to an empty-output refusal", async () => {
	const fake = fakeReviewer();
	const done = runExternalReviewer(reviewerRequest(), { spawn: () => fake.proc });
	await new Promise((resolve) => setImmediate(resolve));
	fake.close(0);
	const outcome = await done;
	assert.equal(outcome.kind, "refused");
	assert.equal(outcome.kind === "refused" ? outcome.code : "", EXTERNAL_REVIEWER_FAILURE.EMPTY_OUTPUT);
});

test("the timeout SIGTERMs the child and resolves a timed-out refusal with the elapsed time and the bound", async () => {
	const fake = fakeReviewer();
	const done = runExternalReviewer(reviewerRequest({ timeoutMs: 25 }), { spawn: () => fake.proc });
	// The fake ignores signals; the runner must still settle on SIGTERM.
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.deepEqual(fake.signals, ["SIGTERM"], "the first kill is SIGTERM, never an immediate SIGKILL");
	fake.close(null, "SIGTERM");
	const outcome = await done;
	assert.equal(outcome.kind, "refused");
	assert.equal(outcome.kind === "refused" ? outcome.code : "", EXTERNAL_REVIEWER_FAILURE.TIMED_OUT);
	assert.equal(outcome.kind === "refused" ? outcome.evidence.timeoutMs : undefined, 25);
	assert.ok(typeof (outcome.kind === "refused" ? outcome.evidence.elapsedMs : 0) === "number");
	assert.ok(Number(outcome.kind === "refused" ? outcome.evidence.elapsedMs : 0) >= 25);
});

test("the SIGKILL escalation fires after the SIGTERM grace", async () => {
	const fake = fakeReviewer();
	const done = runExternalReviewer(reviewerRequest({ timeoutMs: 20 }), { spawn: () => fake.proc });
	await new Promise((resolve) => setTimeout(resolve, 5_300));
	assert.deepEqual(fake.signals, ["SIGTERM", "SIGKILL"]);
	fake.close(null, "SIGKILL");
	await done;
});

test("a caller abort maps to an aborted refusal", async () => {
	const fake = fakeReviewer();
	const controller = new AbortController();
	const done = runExternalReviewer(reviewerRequest({ signal: controller.signal }), { spawn: () => fake.proc });
	controller.abort();
	fake.close(null, "SIGTERM");
	const outcome = await done;
	assert.equal(outcome.kind, "refused");
	assert.equal(outcome.kind === "refused" ? outcome.code : "", EXTERNAL_REVIEWER_FAILURE.ABORTED);
});

test("stdout beyond the reviewer output bound maps to output-too-large", async () => {
	const fake = fakeReviewer();
	const done = runExternalReviewer(reviewerRequest(), { spawn: () => fake.proc });
	fake.writeStdout(Buffer.alloc(5 * 1024 * 1024, "x"));
	await new Promise((resolve) => setImmediate(resolve));
	fake.close(0);
	const outcome = await done;
	assert.equal(outcome.kind, "refused");
	assert.equal(outcome.kind === "refused" ? outcome.code : "", EXTERNAL_REVIEWER_FAILURE.OUTPUT_TOO_LARGE);
});

// ---------------------------------------------------------------------------
// S1: lane resolution.
// ---------------------------------------------------------------------------

test("an explicit harness ref always takes the external lane with that harness and model", () => {
	const consulted: string[] = [];
	const resolveLauncher = () => { consulted.push("consulted"); return undefined; };
	for (const [selection, launcher, model] of [
		["claude/opus", "claude", "opus"],
		["claude-code/opus", "claude-code", "opus"],
		["agy/gemini-4-neon-high", "agy", "gemini-4-neon-high"],
		["codex/o4-mini", "codex", "o4-mini"],
	] as const) {
		const lane = resolveExternalReviewerLane(selection, resolveLauncher);
		assert.deepEqual(lane, { launcher, model }, selection);
	}
	assert.deepEqual(consulted, [], "an explicit harness ref never consults the agent definition");
});

test("an explicit harness ref with an empty model stays fail-closed", () => {
	assert.equal(resolveExternalReviewerLane("claude/", () => "claude"), undefined);
});

test("a bare alias takes the external lane through the role's declared launcher", () => {
	assert.deepEqual(resolveExternalReviewerLane("opus", () => "claude"), { launcher: "claude", model: "opus" });
	assert.deepEqual(resolveExternalReviewerLane("gemini-4-neon-high", () => "agy"), { launcher: "agy", model: "gemini-4-neon-high" });
});

test("a bare alias with no declared external launcher falls through to today's typed refusal", () => {
	assert.equal(resolveExternalReviewerLane("opus", () => undefined), undefined);
	assert.equal(resolveExternalReviewerLane("opus", () => "codex-test"), undefined, "an unknown launcher name is not an external lane");
});

test("a provider/id selection and a missing selection never take the external lane", () => {
	const consulted: string[] = [];
	const resolveLauncher = () => { consulted.push("consulted"); return "claude"; };
	assert.equal(resolveExternalReviewerLane("nan/flash", resolveLauncher), undefined);
	assert.equal(resolveExternalReviewerLane("openai-codex/gpt-6.2-sol", resolveLauncher), undefined);
	assert.equal(resolveExternalReviewerLane(undefined, resolveLauncher), undefined);
	assert.deepEqual(consulted, [], "registry-shaped selections never read the agent definition");
});

// ---------------------------------------------------------------------------
// S1/S2 at the relay boundary: fake gentle-ai materialize + injected runner.
// ---------------------------------------------------------------------------

const FAKE_GENTLE_AI = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (process.env.EXTERNAL_LANE_FAKE_LOG) fs.appendFileSync(process.env.EXTERNAL_LANE_FAKE_LOG, JSON.stringify({ argv }) + "\\n");
if (argv.some((token) => token === "--materialize" || token.startsWith("--materialize="))) {
	const mode = process.env.EXTERNAL_LANE_FAKE_MATERIALIZE_MODE || "ok";
	if (mode === "ok") { process.stdout.write(Buffer.from(process.env.EXTERNAL_LANE_FAKE_PROMPT_B64 || "", "base64")); process.exit(0); }
	process.stderr.write("materialize exploded\\n"); process.exit(3);
}
process.stderr.write("unexpected fake gentle-ai invocation\\n");
process.exit(9);
`;

const BINDING_TOKENS = Object.freeze([
	"--lineage=ext-external-lane",
	`--expected-revision=sha256:${"c".repeat(64)}`,
	`--target=sha256:${"d".repeat(64)}`,
	`--repository-context=rctx1_${"e".repeat(64)}`,
	"--lens=review-risk",
	"--order=0",
	`--subject-hash=sha256:${"a".repeat(64)}`,
]);
const CAPTURE_TOKENS = Object.freeze([...BINDING_TOKENS, "--agent=pi", "--materialize=true"]);
const SUBMISSION: ReviewCaptureSubmissionV1 = Object.freeze({
	operationToken: "capture-result",
	argumentTokens: Object.freeze([...BINDING_TOKENS, "--input={{value}}"]),
	values: Object.freeze([{ slot: "reviewer_result", domain: "artifact_path_or_stdin", substitutionLocation: BINDING_TOKENS.length }]),
});

interface RelayHarness {
	gentleAi: string;
	targetCwd: string;
	environment: NodeJS.ProcessEnv;
}

function relayHarness(t: test.TestContext, overrides: Record<string, string> = {}): RelayHarness {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-ext-lane-harness-")));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const gentleAi = join(directory, "gentle-ai");
	writeFileSync(gentleAi, FAKE_GENTLE_AI);
	chmodSync(gentleAi, 0o755);
	const targetCwd = join(directory, "target-worktree");
	mkdirSync(targetCwd);
	const environment: NodeJS.ProcessEnv = {
		...process.env,
		EXTERNAL_LANE_FAKE_LOG: join(directory, "gentle-ai.log"),
		EXTERNAL_LANE_FAKE_PROMPT_B64: PROMPT_BYTES.toString("base64"),
		...overrides,
	};
	delete environment[GENTLE_PI_REVIEW_RELAY_CONTRACT_ENV];
	return { gentleAi, targetCwd, environment };
}

function externalRelayRequest(fixture: RelayHarness, overrides: Record<string, unknown> = {}): ReviewHostRelayRequest {
	return {
		captureArgumentTokens: CAPTURE_TOKENS,
		submission: SUBMISSION,
		gentleAiExecutable: fixture.gentleAi,
		targetCwd: fixture.targetCwd,
		routingKey: "review-risk",
		externalReviewer: { launcher: "claude", model: "opus" },
		environment: fixture.environment,
		gentleAiTimeoutMs: 30_000,
		piTimeoutMs: 60_000,
		...overrides,
	} as ReviewHostRelayRequest;
}

const neverInProcess = () => { throw new Error("the in-process reviewer must never run on the external lane"); };

test("the external lane materializes the same prompt and feeds the exact bytes to the external runner without a registry", async (t) => {
	const fixture = relayHarness(t);
	const runnerRequests: ExternalReviewerRequest[] = [];
	const prepared = await prepareReviewHostRelaySlot(externalRelayRequest(fixture), neverInProcess, async (request) => {
		runnerRequests.push(request);
		return { kind: "text", text: '{"findings":[]}', evidence: { launcher: "claude", model: "opus", elapsedMs: 12 } };
	});
	assert.equal(runnerRequests.length, 1);
	assert.deepEqual(runnerRequests[0]!.prompt, PROMPT_BYTES, "the provider-materialized prompt bytes are unchanged");
	assert.equal(runnerRequests[0]!.launcher, "claude");
	assert.equal(runnerRequests[0]!.model, "opus");
	assert.equal(runnerRequests[0]!.routingKey, "review-risk");
	assert.equal(runnerRequests[0]!.cwd, fixture.targetCwd);
	assert.equal(runnerRequests[0]!.timeoutMs, 60_000);
	assert.deepEqual(prepared.reviewerEvidence, { launcher: "claude", model: "opus", elapsedMs: 12 });
	assert.equal(existsSync(fixture.environment.EXTERNAL_LANE_FAKE_LOG!), true, "materialize ran");
});

test("external refusals map onto the existing typed relay kinds", async (t) => {
	const cases: Array<{ code: string; expectedKind: string; timedOut?: boolean }> = [
		{ code: EXTERNAL_REVIEWER_FAILURE.FAILED, expectedKind: REVIEW_HOST_RELAY_FAILURE.PI_FAILED },
		{ code: EXTERNAL_REVIEWER_FAILURE.LAUNCH_FAILED, expectedKind: REVIEW_HOST_RELAY_FAILURE.PI_FAILED },
		{ code: EXTERNAL_REVIEWER_FAILURE.TIMED_OUT, expectedKind: REVIEW_HOST_RELAY_FAILURE.PI_TIMED_OUT, timedOut: true },
		{ code: EXTERNAL_REVIEWER_FAILURE.ABORTED, expectedKind: REVIEW_HOST_RELAY_FAILURE.REVIEWER_ABORTED },
		{ code: EXTERNAL_REVIEWER_FAILURE.EMPTY_OUTPUT, expectedKind: REVIEW_HOST_RELAY_FAILURE.REVIEWER_EMPTY_OUTPUT },
		{ code: EXTERNAL_REVIEWER_FAILURE.OUTPUT_TOO_LARGE, expectedKind: REVIEW_HOST_RELAY_FAILURE.REVIEWER_OUTPUT_TOO_LARGE },
	];
	for (const entry of cases) {
		const fixture = relayHarness(t);
		const evidence = { launcher: "claude", model: "opus", routingKey: "review-risk", elapsedMs: 40, timeoutMs: 60_000 };
		await assert.rejects(
			() => prepareReviewHostRelaySlot(externalRelayRequest(fixture), neverInProcess, async () => ({ kind: "refused", code: entry.code as never, message: `external reviewer refused: ${entry.code}`, evidence })),
			(error: unknown) => {
				assert.ok(error instanceof Error, `expected a typed error for ${entry.code}`);
				const relayError = error as Error & { kind?: string; stage?: string; timedOut?: boolean; reviewerEvidence?: Record<string, unknown> };
				assert.equal(relayError.kind, entry.expectedKind, entry.code);
				assert.equal(relayError.stage, "pi");
				assert.equal(relayError.timedOut, entry.timedOut === true, entry.code);
				assert.deepEqual(relayError.reviewerEvidence, evidence, entry.code);
				return true;
			},
		);
	}
});

test("an external reviewer with an unknown harness is refused typed before materialize", async (t) => {
	const fixture = relayHarness(t);
	rmSync(fixture.environment.EXTERNAL_LANE_FAKE_LOG!, { force: true });
	await assert.rejects(
		() => prepareReviewHostRelaySlot(externalRelayRequest(fixture, { externalReviewer: { launcher: "codex-test", model: "m" } }), neverInProcess, async () => { throw new Error("unexpected external run"); }),
		(error: unknown) => {
			const relayError = error as Error & { kind?: string };
			assert.equal(relayError.kind, REVIEW_HOST_RELAY_FAILURE.REVIEWER_CONFIG_INVALID);
			assert.match(relayError.message, /external reviewer lane/);
			return true;
		},
	);
	assert.equal(existsSync(fixture.environment.EXTERNAL_LANE_FAKE_LOG!), false, "nothing launched");
});

test("an external reviewer with an empty model is refused typed before materialize", async (t) => {
	const fixture = relayHarness(t);
	await assert.rejects(
		() => prepareReviewHostRelaySlot(externalRelayRequest(fixture, { externalReviewer: { launcher: "claude", model: "" } }), neverInProcess, async () => { throw new Error("unexpected external run"); }),
		(error: unknown) => {
			const relayError = error as Error & { kind?: string };
			assert.equal(relayError.kind, REVIEW_HOST_RELAY_FAILURE.REVIEWER_CONFIG_INVALID);
			return true;
		},
	);
});

// S1(c): without externalReviewer the in-process path is exactly today's.
test("a provider/id selection without externalReviewer still runs the in-process reviewer", async (t) => {
	const fixture = relayHarness(t);
	const registry: InProcessReviewerRegistry = {
		find: () => ({ id: "gpt-5", name: "GPT-5", api: "openai-responses", provider: "openai", baseUrl: "https://example.invalid", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8192 }) as never,
		getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
	};
	let externalRuns = 0;
	const runReviewer = async () => ({ kind: "text" as const, text: '{"in-process":true}', reviewerModel: "openai/gpt-5" });
	const prepared = await prepareReviewHostRelaySlot(
		{ ...externalRelayRequest(fixture, { externalReviewer: undefined, reviewerRegistry: registry, selection: "openai/gpt-5" }), externalReviewer: undefined } as unknown as ReviewHostRelayRequest,
		runReviewer as never,
		async () => { externalRuns += 1; throw new Error("unexpected external run"); },
	);
	assert.equal(externalRuns, 0);
	assert.equal(prepared.resultByteLength, Buffer.from('{"in-process":true}', "utf8").length);
});

// ---------------------------------------------------------------------------
// S1 in the extension: the request builder decides the lane.
// ---------------------------------------------------------------------------

function isolatedHomes(t: test.TestContext, agentDefinition: string): void {
	const agentHome = mkdtempSync(join(tmpdir(), "gentle-pi-ext-lane-agent-home-"));
	mkdirSync(join(agentHome, "agents"), { recursive: true });
	writeFileSync(join(agentHome, "agents", "review-risk.md"), agentDefinition);
	const configHome = mkdtempSync(join(tmpdir(), "gentle-pi-ext-lane-config-"));
	writeFileSync(join(configHome, "models.json"), `${JSON.stringify({ "review-risk": { model: "opus" } }, null, 2)}\n`);
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const previousConfigHome = process.env.GENTLE_PI_CONFIG_HOME;
	process.env.GENTLE_PI_AGENT_HOME = agentHome;
	process.env.GENTLE_PI_CONFIG_HOME = configHome;
	t.after(() => {
		if (previousAgentHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME; else process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		if (previousConfigHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME; else process.env.GENTLE_PI_CONFIG_HOME = previousConfigHome;
		rmSync(agentHome, { recursive: true, force: true });
		rmSync(configHome, { recursive: true, force: true });
	});
}

test("reviewHostRelaySelection routes an explicit harness ref without consulting the agent definition", () => {
	const launch = __testing.reviewHostRelaySelection("risk", { "review-risk": { model: "claude/opus" } }, undefined, undefined, () => { throw new Error("must not consult"); });
	assert.deepEqual(launch.externalReviewer, { launcher: "claude", model: "opus" });
	assert.equal(launch.selection, "claude/opus");
	assert.equal(launch.routingKey, "review-risk");
});

test("reviewHostRelaySelection routes a bare alias through the role's declared external launcher", () => {
	const launch = __testing.reviewHostRelaySelection("risk", { "review-risk": { model: "opus" } }, undefined, undefined, (key) => key === "review-risk" ? "claude" : undefined);
	assert.deepEqual(launch.externalReviewer, { launcher: "claude", model: "opus" });
	assert.equal(launch.selection, "opus");
});

test("reviewHostRelaySelection keeps the fail-closed refusal for a bare alias with no external launcher", () => {
	const launch = __testing.reviewHostRelaySelection("risk", { "review-risk": { model: "opus" } }, undefined, undefined, () => undefined);
	assert.equal(launch.externalReviewer, undefined);
	assert.equal(launch.selection, "opus");
});

test("reviewHostRelaySelection keeps provider/id selections in-process", () => {
	const launch = __testing.reviewHostRelaySelection("risk", { "review-risk": { model: "nan/flash" } }, undefined, undefined, () => { throw new Error("must not consult"); });
	assert.equal(launch.externalReviewer, undefined);
	assert.equal(launch.selection, "nan/flash");
});

// Full capture wiring: the built relay request carries the external lane.
function repository(t: test.TestContext): string {
	const cwd = mkdtempSync(join(tmpdir(), "gentle-pi-ext-lane-repo-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	execFileSync("git", ["init", "-b", "main"], { cwd });
	writeFileSync(join(cwd, "app.ts"), "export const value = 1;\n");
	execFileSync("git", ["add", "."], { cwd });
	execFileSync("git", ["-c", "user.name=Ext Lane Test", "-c", "user.email=ext@example.invalid", "commit", "-m", "initial"], { cwd });
	return cwd;
}

const SHA = `sha256:${"1".repeat(64)}`;
const TREE = "2".repeat(40);

function bindingArguments(lineageId: string, lens: string, order: number, revision = SHA): ReviewCollectInputV3["arguments"] {
	return [
		{ name: "lineage", value: lineageId, token: `--lineage=${lineageId}` },
		{ name: "expected-revision", value: revision, token: `--expected-revision=${revision}` },
		{ name: "target", value: SHA, token: `--target=${SHA}` },
		{ name: "repository-context", value: `rctx1_${"e".repeat(64)}`, token: `--repository-context=rctx1_${"e".repeat(64)}` },
		{ name: "lens", value: lens, token: `--lens=${lens}` },
		{ name: "order", value: String(order), token: `--order=${order}` },
		{ name: "subject-hash", value: `sha256:${String(order).repeat(64)}`, token: `--subject-hash=sha256:${String(order).repeat(64)}` },
	];
}

function providerSubmission(lineageId: string, lens: string, order: number, revision = SHA): ReviewCaptureSubmissionV1 {
	const bindingTokens = bindingArguments(lineageId, lens, order, revision).map((argument) => argument.token!);
	return {
		operationToken: "capture-result",
		argumentTokens: [...bindingTokens, "--input={{value}}"],
		values: [{ slot: "reviewer_result", domain: "artifact_path_or_stdin", substitutionLocation: bindingTokens.length }],
	};
}

function relayCollectInput(lineageId: string, lens: "review-risk" | "review-resilience" | "review-readability" | "review-reliability", order: number): ReviewCollectInputV3 {
	return {
		name: "reviewer_result",
		schema: "https://gentle-ai.dev/schema/review/reviewer/v1",
		captureOperation: "review.capture-result",
		arguments: [
			...bindingArguments(lineageId, lens, order),
			{ name: "agent", value: "pi", token: "--agent=pi" },
			{ name: "materialize", value: "true", token: "--materialize=true" },
		],
		artifactSubject: {
			schema: "gentle-ai.review-artifact-subject/v2", subjectHash: `sha256:${String(order).repeat(64)}`,
			lineageId, authorityRevision: SHA, targetIdentity: SHA, baseTree: TREE, candidateTree: TREE,
			changedPathManifestSha256: SHA, lens, selectedOrder: order,
		},
		baseTree: TREE, candidateTree: TREE, changedPathManifest: [],
		submission: providerSubmission(lineageId, lens, order),
	};
}

// A hand-built already-decoded STATUS (the same shape the routing tests cast),
// so no fixture binary is needed: the harness returns it as targetStatus's
// decoded result directly.
function finalizeStatus(lineageId: string, inputs: readonly ReviewCollectInputV3[]): ReviewStatusV3 {
	return {
		contract: "gentle-ai.review-integration/v2",
		applicability: "current_target",
		authority: { version: "compact-v2", lineageId, state: "reviewing", generation: 1, revision: SHA },
		action: "stop",
		replayability: "unknown",
		targetIdentity: SHA,
		projection: {
			schema: "gentle-ai.review-candidate-projection/v1",
			kind: "current-changes",
			projection: "workspace",
			baseTree: TREE,
			initialReviewTree: TREE,
			currentCandidateTree: TREE,
			pathsDigest: SHA,
			paths: ["app.ts"],
			intendedUntracked: [],
			intendedUntrackedProof: SHA,
			initialSnapshotIdentity: SHA,
			currentSnapshotIdentity: SHA,
		},
		candidates: [],
		repositoryContext: { capability: "review.opaque_repository_context", handle: `rctx1_${"e".repeat(64)}`, revision: SHA, targetIdentity: SHA },
		nextTransition: { kind: "collect", reasonCode: "reviewer_results_required", collect: { inputs: [...inputs] } },
		raw: { schema: "gentle-ai.review-integration.status/v3", action: "stop", lineage_id: lineageId },
	} as unknown as ReviewStatusV3;
}

interface CaptureHarness {
	statusQueue: ReviewStatusV3[];
	native: NativeReviewCli;
}

function nativeHarness(statuses: readonly ReviewStatusV3[]): CaptureHarness {
	const harness: CaptureHarness = { statusQueue: [...statuses], native: undefined as unknown as NativeReviewCli };
	harness.native = {
		start: async () => { throw new Error("unexpected START"); },
		reviewStatus: async () => { throw new Error("unexpected compact STATUS"); },
		targetStatus: async () => {
			const next = harness.statusQueue.shift();
			if (next === undefined) throw new Error("status queue exhausted");
			return next;
		},
	} as unknown as NativeReviewCli;
	return harness;
}

test("the capture request for an externally-routed lens carries its external reviewer lane", async (t) => {
	isolatedHomes(t, [
		"---",
		"name: review-risk",
		"description: risk reviewer",
		"model: opus",
		"runtime: external",
		"launcher: claude",
		"---",
		"",
		"You are a read-only reviewer.",
		"",
	].join("\n"));
	const cwd = repository(t);
	const lineageId = "ext-lane-capture";
	const input = relayCollectInput(lineageId, "review-risk", 0);
	const harness = nativeHarness([finalizeStatus(lineageId, [input])]);
	const relayed: ReviewHostRelayRequest[] = [];
	t.after(() => __testing.setReviewHostRelayRunnerForTesting());
	__testing.setReviewHostRelayRunnerForTesting(async (request: ReviewHostRelayRequest) => {
		relayed.push(request);
		return { promptByteLength: 64, resultByteLength: 32, submission: '{"admission_decision":"completed"}' };
	});
	const selected = harness.statusQueue[0]!.nextTransition!.collect!.inputs[0]!;
	const result = await __testing.executeReviewCaptureOperation(
		{ lineageId, collectBinding: selected, reviewerRunAcknowledged: true },
		cwd, harness.native, undefined, undefined, undefined, false, undefined,
	) as Record<string, unknown>;
	assert.equal(result.status, "captured", JSON.stringify(result));
	assert.equal(relayed.length, 1);
	assert.equal(relayed[0]!.routingKey, "review-risk");
	assert.deepEqual(relayed[0]!.externalReviewer, { launcher: "claude", model: "opus" });
});

test("the capture request for an in-process lens carries no external reviewer lane", async (t) => {
	isolatedHomes(t, [
		"---",
		"name: review-risk",
		"description: risk reviewer",
		"model: opus",
		"---",
		"",
		"You are a read-only reviewer.",
		"",
	].join("\n"));
	const cwd = repository(t);
	const lineageId = "ext-lane-inprocess";
	const input = relayCollectInput(lineageId, "review-risk", 0);
	const harness = nativeHarness([finalizeStatus(lineageId, [input])]);
	const relayed: ReviewHostRelayRequest[] = [];
	t.after(() => __testing.setReviewHostRelayRunnerForTesting());
	__testing.setReviewHostRelayRunnerForTesting(async (request: ReviewHostRelayRequest) => {
		relayed.push(request);
		return { promptByteLength: 64, resultByteLength: 32, submission: '{"admission_decision":"completed"}' };
	});
	const selected = harness.statusQueue[0]!.nextTransition!.collect!.inputs[0]!;
	const result = await __testing.executeReviewCaptureOperation(
		{ lineageId, collectBinding: selected, reviewerRunAcknowledged: true },
		cwd, harness.native, undefined, undefined, undefined, false, undefined,
	) as Record<string, unknown>;
	assert.equal(result.status, "captured", JSON.stringify(result));
	assert.equal(relayed.length, 1);
	assert.equal(relayed[0]!.externalReviewer, undefined, "a definition without runtime: external stays on the in-process lane");
});
