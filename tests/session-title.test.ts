import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	SESSION_TITLE_COMMAND,
	SESSION_TITLE_ENTRY,
	SESSION_TITLE_EXCERPT_CHARS,
	SESSION_TITLE_TOPIC_MAX,
	buildTitlePrompt,
	composeTitle,
	extractTopic,
	lastMessageExcerpts,
	manualBaseFromName,
	projectName,
	runSessionTitleCheck,
	sessionTitleStateFromBranch,
	type SessionTitleCheckDeps,
	type SessionTitleState,
} from "../lib/session-title.ts";
import { createSessionTitleExtension } from "../extensions/gentle-session-title.ts";

// ---------------------------------------------------------------------------
// Pure logic (odd/tasks/session-title-dynamic.md T2, S1–S4).
// ---------------------------------------------------------------------------

test("composeTitle joins base and topic with an em dash and falls back to the base", () => {
	assert.equal(composeTitle("wise-flow", "auth flow"), "wise-flow — auth flow");
	assert.equal(composeTitle("wise-flow", ""), "wise-flow");
	assert.equal(composeTitle("wise-flow"), "wise-flow");
});

test("extractTopic keeps the first bounded line and drops decoration", () => {
	assert.equal(extractTopic('"fixing the auth flow"\nsecond line ignored'), "fixing the auth flow");
	assert.equal(extractTopic("- deploy pipeline"), "deploy pipeline");
	assert.equal(extractTopic("x".repeat(80)).length, SESSION_TITLE_TOPIC_MAX);
	assert.equal(extractTopic("   \n  "), undefined);
	assert.equal(extractTopic(undefined), undefined);
});

test("manualBaseFromName separates our own auto title from a human-set name", () => {
	assert.equal(manualBaseFromName("wise-flow — auth flow", "wise-flow — auth flow"), undefined);
	assert.equal(manualBaseFromName("Release prep", "wise-flow — auth flow"), "Release prep");
	assert.equal(manualBaseFromName(undefined, "wise-flow — auth flow"), undefined);
	assert.equal(manualBaseFromName("   ", "wise-flow — auth flow"), undefined);
});

test("projectName prefers the git toplevel basename over the cwd", () => {
	assert.equal(projectName("/work/repo/.worktrees/wt", "/work/repo"), "repo");
	assert.equal(projectName("/work/repo"), "repo");
	assert.equal(projectName(""), "session");
});

test("session title state replays the newest entry and suppresses malformed newer state", () => {
	const older = { type: "custom", customType: SESSION_TITLE_ENTRY, data: { schema: 1, lastTopic: "old topic" } };
	const newer = { type: "custom", customType: SESSION_TITLE_ENTRY, data: { schema: 1, lastTopic: "new topic", autoTitle: "proj — new topic" } };
	assert.deepEqual(sessionTitleStateFromBranch([older, newer]), { autoTitle: "proj — new topic", lastTopic: "new topic" });
	const broken = { type: "custom", customType: SESSION_TITLE_ENTRY, data: { schema: 9 } };
	assert.deepEqual(sessionTitleStateFromBranch([older, broken]), {}, "a malformed newest record suppresses older knowledge");
	assert.deepEqual(sessionTitleStateFromBranch([{ type: "message", message: { role: "user", content: "hi" } }]), {});
});

test("lastMessageExcerpts take the newest user and assistant text, bounded and single-line", () => {
	const branch = [
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "first" }] } },
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "reply one" }] } },
		{ type: "message", message: { role: "toolResult", toolName: "bash", content: "output" } },
		{ type: "message", message: { role: "user", content: [{ type: "text", text: `latest user ${"x".repeat(600)}` }] } },
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "latest reply" }] } },
	];
	const excerpts = lastMessageExcerpts(branch);
	assert.equal(excerpts.user?.length, SESSION_TITLE_EXCERPT_CHARS, "the excerpt is bounded");
	assert.match(excerpts.user ?? "", /^latest user x+…$/, "the head of the newest user message survives");
	assert.equal(excerpts.assistant, "latest reply");
});

test("buildTitlePrompt carries base, title, topic and excerpts", () => {
	const prompt = buildTitlePrompt({ base: "proj", currentTitle: "proj — old", lastTopic: "old", userExcerpt: "user text", assistantExcerpt: "assistant text" });
	for (const part of ["proj", "proj — old", "old", "user text", "assistant text"]) assert.ok(prompt.includes(part), part);
});

// ---------------------------------------------------------------------------
// The cheap-model check (T3): one call, silent failures, changed-only rename.
// ---------------------------------------------------------------------------

interface RecordedCall { model: unknown; context: unknown; options: Record<string, unknown> }

function checkDeps(text: string | Error, overrides: Partial<SessionTitleCheckDeps> = {}): { deps: SessionTitleCheckDeps; calls: RecordedCall[] } {
	const calls: RecordedCall[] = [];
	const deps: SessionTitleCheckDeps = {
		registry: {
			find: () => ({ id: "deepseek-v4-flash", provider: "nan" }) as never,
			getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "synthetic-key" }),
		},
		complete: async (model: never, context: never, options: never) => {
			calls.push({ model, context, options: options as Record<string, unknown> });
			if (text instanceof Error) throw text;
			return { content: [{ type: "text", text }], stopReason: "stop" } as never;
		},
		gitTop: async () => "/work/repo",
		timeoutMs: 2_000,
		...overrides,
	};
	return { deps, calls };
}

test("a settled turn resolves the cheap model once and applies a changed title", async () => {
	const { deps, calls } = checkDeps("auth flow");
	const result = await runSessionTitleCheck({ cwd: "/work/repo", state: {} }, deps);
	assert.equal(result.kind, "applied");
	assert.equal(result.title, "repo — auth flow");
	assert.equal(result.state.autoTitle, "repo — auth flow");
	assert.equal(result.state.lastTopic, "auth flow");
	assert.equal(calls.length, 1);
	const { context, options } = calls[0]!;
	assert.match(String((context as { systemPrompt?: string }).systemPrompt), /60/, "the topic bound is part of the instruction");
	assert.ok(String((context as { messages?: Array<{ content?: string }> }).messages?.[0]?.content).includes("repo"), "the base reaches the model");
	assert.equal((options as { apiKey?: string }).apiKey, "synthetic-key");
});

test("the same topic keeps the current name untouched", async () => {
	const { deps, calls } = checkDeps("auth flow");
	const result = await runSessionTitleCheck(
		{ cwd: "/work/repo", currentName: "repo — auth flow", state: { autoTitle: "repo — auth flow", lastTopic: "auth flow" } },
		deps);
	assert.equal(result.kind, "unchanged");
	assert.equal(result.state.autoTitle, "repo — auth flow");
	assert.equal(calls.length, 1, "the cheap model still answers once per turn");
});

test("a manual name stays frozen and a legacy composed title is restored to the stored manual base", async () => {
	const { deps, calls } = checkDeps("ship list");
	const legacy = await runSessionTitleCheck(
		{ cwd: "/work/repo", currentName: "My Release — draft", state: { autoTitle: "My Release — draft", manualBase: "My Release" } },
		deps);
	assert.equal(legacy.kind, "applied");
	assert.equal(legacy.title, "My Release", "the topic suffix is dropped and the manual base restored");
	assert.equal(legacy.state.autoTitle, "My Release");
	assert.equal(calls.length, 0, "a frozen manual name costs no model call");
	const detected = await runSessionTitleCheck({ cwd: "/work/repo", currentName: "Human label", state: { autoTitle: "repo — old" } }, deps);
	assert.equal(detected.kind, "unchanged", "a human-set name is never rewritten");
	assert.equal(detected.state.manualBase, "Human label");
	assert.equal((await runSessionTitleCheck({ cwd: "/work/repo", currentName: "Human label", state: detected.state }, deps)).kind, "unchanged");
	assert.equal(calls.length, 0, "still no model call while the manual name stands");
});

test("a missing model, failed auth, missing registry or failed completion skips silently", async () => {
	const noModel = checkDeps("t");
	noModel.deps.registry = { find: () => undefined, getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "k" }) };
	assert.equal((await runSessionTitleCheck({ cwd: "/w", state: {} }, noModel.deps)).kind, "skipped");
	const noAuth = checkDeps("t");
	noAuth.deps.registry = { find: () => ({ id: "m", provider: "p" }) as never, getApiKeyAndHeaders: async () => ({ ok: false as const, error: "no key" }) };
	assert.equal((await runSessionTitleCheck({ cwd: "/w", state: {} }, noAuth.deps)).kind, "skipped");
	const failing = checkDeps(new Error("provider down"));
	assert.equal((await runSessionTitleCheck({ cwd: "/w", state: {} }, failing.deps)).kind, "skipped");
	const noRegistry = checkDeps("t", { registry: undefined });
	assert.equal((await runSessionTitleCheck({ cwd: "/w", state: {} }, noRegistry.deps)).kind, "skipped");
});

test("a slow completion aborts at the timeout and skips", async () => {
	const calls: Array<Record<string, unknown>> = [];
	const deps: SessionTitleCheckDeps = {
		registry: { find: () => ({ id: "m", provider: "p" }) as never, getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "k" }) },
		complete: (_model: never, _context: never, options: never) => {
			const signal = (options as { signal?: AbortSignal }).signal;
			calls.push({ signal });
			return new Promise((_, reject) => { signal?.addEventListener("abort", () => reject(new Error("aborted"))); });
		},
		gitTop: async () => "/work/repo",
		timeoutMs: 30,
	};
	const result = await runSessionTitleCheck({ cwd: "/work/repo", state: {} }, deps);
	assert.equal(result.kind, "skipped");
	assert.equal(calls.length, 1);
});

// ---------------------------------------------------------------------------
// Extension wiring (T3): hooks, child skip, persistence, /session-title.
// ---------------------------------------------------------------------------

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

function fakePi() {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { description?: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
	const names: string[] = [];
	const entries: Array<{ type?: string; customType: string; data: unknown }> = [];
	const name: { value: string | undefined } = { value: undefined };
	const pi = {
		on(eventName: string, fn: Handler) { handlers.set(eventName, [...(handlers.get(eventName) ?? []), fn]); },
		registerCommand(commandName: string, options: { description?: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) { commands.set(commandName, options); },
		setSessionName(value: string) { name.value = value; names.push(value); },
		// The branch entry shape pi actually stores (type "custom" + customType).
		appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
	} as unknown as ExtensionAPI;
	const fire = async (eventName: string, ctx: ExtensionContext, event: unknown = {}) => { for (const fn of handlers.get(eventName) ?? []) await fn(event, ctx); };
	return { pi, fire, commands, names, entries, name, handlers };
}

interface CtxOptions {
	cwd?: string;
	branch?: unknown[];
	model?: unknown | null;
	notify?: Array<[string, string]>;
	mode?: string;
	hasUI?: boolean;
}

function fakeCtx(name: { value: string | undefined }, options: CtxOptions = {}): ExtensionContext {
	const model = options.model === null ? undefined : options.model ?? { id: "deepseek-v4-flash", provider: "nan", api: "openai-completions" };
	return {
		hasUI: options.hasUI ?? true,
		mode: options.mode ?? "tui",
		cwd: options.cwd ?? "/work/repo",
		model,
		modelRegistry: {
			find: () => model,
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "synthetic-key" }),
		},
		ui: { notify: (message: string, level?: string) => { options.notify?.push([message, level ?? "info"]); } },
		sessionManager: {
			getSessionId: () => "sess-title",
			getSessionName: () => name.value,
			getCwd: () => options.cwd ?? "/work/repo",
			getBranch: () => options.branch ?? [],
		},
	} as unknown as ExtensionContext;
}

function fakeComplete(text: string) {
	const calls: RecordedCall[] = [];
	const complete = async (model: never, context: never, options: never) => {
		calls.push({ model, context, options: options as Record<string, unknown> });
		return { content: [{ type: "text", text }], stopReason: "stop" } as never;
	};
	return { complete, calls };
}

const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 10)); };

async function eventually(check: () => boolean, what = "condition"): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 5));
	}
	assert.ok(check(), what);
}

test("a settled turn titles the session through the cheap model, once per turn", async () => {
	const { pi, fire, names, name } = fakePi();
	const complete = fakeComplete("auth flow");
	createSessionTitleExtension({ env: {}, complete: complete.complete, timeoutMs: 2_000 })(pi);
	const ctx = fakeCtx(name, { cwd: "/work/repo" });
	await fire("session_start", ctx, { reason: "startup" });
	await fire("turn_end", ctx, { type: "turn_end" });
	await eventually(() => names.length === 1, "the title is applied");
	assert.deepEqual(names, ["repo — auth flow"]);
	await fire("agent_settled", ctx, { aborted: false });
	await settle();
	assert.equal(complete.calls.length, 1, "agent_settled in the same window does not double-call");
	await fire("turn_end", ctx, { type: "turn_end" });
	await eventually(() => complete.calls.length === 2, "the next turn checks again");
	assert.deepEqual(names, ["repo — auth flow"], "an unchanged topic never renames");
});

test("a delegated child session never registers hooks or the command", () => {
	const { pi, handlers, commands } = fakePi();
	createSessionTitleExtension({ env: { GENTLE_PI_AGENTS_CHILD: "1" } })(pi);
	assert.equal(handlers.size, 0);
	assert.equal(commands.size, 0);
});

test("a host without the session-name API registers nothing", () => {
	const { pi, handlers, commands } = fakePi();
	delete (pi as { setSessionName?: unknown }).setSessionName;
	createSessionTitleExtension({ env: {} })(pi);
	assert.equal(handlers.size, 0);
	assert.equal(commands.size, 0);
});

test("a non-interactive host tracks no session", async () => {
	const { pi, fire, names, name } = fakePi();
	const complete = fakeComplete("t");
	createSessionTitleExtension({ env: {}, complete: complete.complete, timeoutMs: 2_000 })(pi);
	const ctx = fakeCtx(name, { cwd: "/work/repo", mode: "print", hasUI: false });
	await fire("session_start", ctx, { reason: "startup" });
	await fire("turn_end", ctx);
	await settle();
	assert.deepEqual(names, []);
	assert.equal(complete.calls.length, 0);
});

test("state persists through session entries and a human name resumes as the manual base", async () => {
	const { pi, fire, names, entries, name } = fakePi();
	const complete = fakeComplete("topic one");
	createSessionTitleExtension({ env: {}, complete: complete.complete, timeoutMs: 2_000 })(pi);
	const ctx = fakeCtx(name, { cwd: "/work/repo" });
	await fire("session_start", ctx, { reason: "startup" });
	await fire("turn_end", ctx);
	await eventually(() => names.length === 1, "the first title is applied");
	const entry = entries.find((item) => item.customType === SESSION_TITLE_ENTRY);
	assert.ok(entry, "the applied title is recorded as a custom entry");
	assert.equal((entry.data as { autoTitle?: string }).autoTitle, "repo — topic one");

	const resumed = fakeCtx(name, { branch: [entry], cwd: "/work/repo" });
	await fire("session_start", resumed, { reason: "resume" });
	await fire("turn_end", resumed);
	await eventually(() => complete.calls.length === 2, "the restored session checks again");
	assert.deepEqual(names, ["repo — topic one"], "the restored auto title matches and never renames");

	name.value = "Release prep";
	const manualCtx = fakeCtx(name, { branch: [entry], cwd: "/work/repo" });
	await fire("session_start", manualCtx, { reason: "resume" });
	await fire("turn_end", manualCtx);
	await settle();
	assert.equal(complete.calls.length, 2, "a human name freezes the automatic title: no model call");
	assert.deepEqual(names, ["repo — topic one"], "the manual name is never rewritten");
});

test("/session-title off stops the calls, on resumes and auto forgets the manual base", async () => {
	const { pi, fire, commands, names, name } = fakePi();
	let topic = "auth flow";
	const calls: number[] = [];
	const complete = async () => { calls.push(calls.length); return { content: [{ type: "text", text: topic }], stopReason: "stop" } as never; };
	const messages: Array<[string, string]> = [];
	createSessionTitleExtension({ env: {}, complete, timeoutMs: 2_000 })(pi);
	const ctx = fakeCtx(name, { cwd: "/work/repo", notify: messages });
	await fire("session_start", ctx, { reason: "startup" });
	const command = commands.get(SESSION_TITLE_COMMAND);
	assert.ok(command, "the command is registered");
	await command.handler("off", ctx);
	await fire("turn_end", ctx);
	await settle();
	assert.deepEqual(calls, [], "off makes no model call");
	await command.handler("on", ctx);
	await fire("turn_end", ctx);
	await eventually(() => calls.length === 1, "on resumes the checks");
	assert.deepEqual(names, ["repo — auth flow"]);
	name.value = "My Release";
	await fire("session_info_changed", ctx);
	topic = "ship list";
	await fire("turn_end", ctx);
	await settle();
	assert.deepEqual(names, ["repo — auth flow"], "a human name stays untouched");
	assert.equal(calls.length, 1, "no model call while the manual name stands");
	await command.handler("auto", ctx);
	await eventually(() => names.length === 2, "auto returns to the project base");
	assert.deepEqual(names, ["repo — auth flow", "repo — ship list"]);
	await command.handler("banana", ctx);
	assert.deepEqual(messages.at(-1), ["Usage: /session-title off | on | auto", "warning"]);
});

test("a failing or unknown cheap model leaves the name untouched and throws nowhere", async () => {
	const { pi, fire, names, name } = fakePi();
	createSessionTitleExtension({ env: {}, complete: async () => { throw new Error("provider down"); }, timeoutMs: 100 })(pi);
	const ctx = fakeCtx(name, { cwd: "/work/repo" });
	await fire("session_start", ctx, { reason: "startup" });
	await fire("turn_end", ctx);
	await settle();
	await fire("agent_settled", ctx);
	await settle();
	assert.deepEqual(names, []);

	const second = fakePi();
	createSessionTitleExtension({ env: {}, timeoutMs: 100 })(second.pi);
	const noModel = fakeCtx(second.name, { cwd: "/work/repo", model: null });
	await second.fire("session_start", noModel, { reason: "startup" });
	await second.fire("turn_end", noModel);
	await settle();
	assert.deepEqual(second.names, []);
});
