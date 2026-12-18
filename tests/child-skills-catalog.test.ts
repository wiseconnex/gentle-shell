import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createChildContextExtension } from "../extensions/child-context.ts";
import { CHILD_SKILLS_ALLOWLIST_ENV, CHILD_SKILLS_CATALOG_ENV } from "../lib/agents-runner.ts";

// The runner marks the children of gentle-ai-worker, gentle-ai-explore and
// gentle-ai-verify: their parent injects exact skill paths, so the hook empties
// Pi's skills list and the `<available_skills>` section is never sent.
type BeforeAgentStart = (event: unknown, ctx: unknown) => unknown;

function beforeAgentStart(env: NodeJS.ProcessEnv): BeforeAgentStart {
	let handler: BeforeAgentStart | undefined;
	const pi = { on(name: string, fn: BeforeAgentStart) { if (name === "before_agent_start") handler = fn; } } as unknown as ExtensionAPI;
	createChildContextExtension(env)(pi);
	return handler!;
}

function event() {
	const skills = [{ name: "gentle-ai", filePath: "/pkg/skills/gentle-ai/SKILL.md" }, { name: "user-skill", filePath: "/home/u/.agents/skills/user-skill/SKILL.md" }];
	const contextFiles = [{ path: "/repo/AGENTS.md", content: "# Plain\n" }];
	return { systemPrompt: "base", systemPromptOptions: { appendSystemPrompt: "", contextFiles, skills } };
}

for (const agent of ["gentle-ai-worker", "gentle-ai-explore", "gentle-ai-verify"]) {
	test(`a marked ${agent} child sends no skills catalog`, async () => {
		const handler = beforeAgentStart({ GENTLE_PI_AGENTS_CHILD: "1", [CHILD_SKILLS_CATALOG_ENV]: "1" });
		const e = event();
		const skills = e.systemPromptOptions.skills;
		assert.equal(await handler(e, {}), undefined);
		assert.equal(e.systemPromptOptions.skills, skills, "the same list is emptied in place");
		assert.deepEqual(e.systemPromptOptions.skills, []);
		assert.deepEqual(e.systemPromptOptions.contextFiles.map(file => file.content), ["# Plain\n"], "context files are untouched");
	});
}

test("an unmarked child (any other agent) keeps its skills catalog", async () => {
	const e = event();
	await beforeAgentStart({ GENTLE_PI_AGENTS_CHILD: "1" })(e, {});
	assert.deepEqual(e.systemPromptOptions.skills.map(skill => skill.name), ["gentle-ai", "user-skill"]);
});

test("a primary session keeps its skills catalog even with a stray marker", async () => {
	// Without a scope file override the hook would read the real agent dir's
	// skills-scope.json; point it at a path that does not exist so the primary
	// catalog is untouched regardless of the machine's own configuration.
	for (const env of [
		{ [CHILD_SKILLS_CATALOG_ENV]: "1", GENTLE_AGENT_SKILLS_SCOPE_FILE: join(scopeRoot, "absent.json") },
		{ GENTLE_PI_AGENTS_CHILD: "0", [CHILD_SKILLS_CATALOG_ENV]: "1", GENTLE_AGENT_SKILLS_SCOPE_FILE: join(scopeRoot, "absent.json") },
	]) {
		const e = event();
		await beforeAgentStart(env)(e, {});
		assert.deepEqual(e.systemPromptOptions.skills.map(skill => skill.name), ["gentle-ai", "user-skill"]);
	}
});

test("the skills hook never throws on missing or malformed options", async () => {
	for (const env of [{ GENTLE_PI_AGENTS_CHILD: "1", [CHILD_SKILLS_CATALOG_ENV]: "1" }, { GENTLE_PI_AGENTS_CHILD: "1", [CHILD_SKILLS_ALLOWLIST_ENV]: '["a"]' }]) {
		const handler = beforeAgentStart(env);
		for (const e of [undefined, {}, { systemPromptOptions: null }, { systemPromptOptions: { skills: "x" } }]) {
			await assert.doesNotReject(async () => handler(e, {}));
		}
	}
});

// Skills scope (S1/S2): a scoped child keeps project skills always and drops
// global/package skills that are not on the allowlist.
interface SkillEntry { name: string; sourceInfo: { scope: string; origin?: string }; filePath: string }

function scopedEvent() {
	const skills: SkillEntry[] = [
		{ name: "pkg-skill", sourceInfo: { scope: "user", origin: "package" }, filePath: "/pkg/skills/pkg-skill/SKILL.md" },
		{ name: "user-skill", sourceInfo: { scope: "user", origin: "top-level" }, filePath: "/home/u/.agents/skills/user-skill/SKILL.md" },
		{ name: "project-skill", sourceInfo: { scope: "project" }, filePath: "/repo/.pi/skills/project-skill/SKILL.md" },
	];
	const contextFiles = [{ path: "/repo/AGENTS.md", content: "# Plain\n" }];
	return { systemPrompt: "base", systemPromptOptions: { appendSystemPrompt: "", contextFiles, skills } };
}

test("an allowlisted child keeps named global/package skills and project skills, in place", async () => {
	const handler = beforeAgentStart({ GENTLE_PI_AGENTS_CHILD: "1", [CHILD_SKILLS_ALLOWLIST_ENV]: '["pkg-skill"]' });
	const e = scopedEvent();
	const skills = e.systemPromptOptions.skills;
	await handler(e, {});
	assert.equal(e.systemPromptOptions.skills, skills, "the same list is filtered in place");
	assert.deepEqual(e.systemPromptOptions.skills.map((skill: SkillEntry) => skill.name), ["pkg-skill", "project-skill"], "the unnamed user skill is dropped, the project skill survives");
	assert.deepEqual(e.systemPromptOptions.contextFiles.map(file => file.content), ["# Plain\n"], "context files are untouched");
});

test("a skills: none child keeps only its project skills, ahead of the no-catalog flag", async () => {
	// The runner sets both markers for `skills: none`; the allowlist wins.
	const handler = beforeAgentStart({ GENTLE_PI_AGENTS_CHILD: "1", [CHILD_SKILLS_ALLOWLIST_ENV]: "[]", [CHILD_SKILLS_CATALOG_ENV]: "1" });
	const e = scopedEvent();
	await handler(e, {});
	assert.deepEqual(e.systemPromptOptions.skills.map((skill: SkillEntry) => skill.name), ["project-skill"]);
});

test("scoping keeps only project skills among malformed entries and never throws", async () => {
	const handler = beforeAgentStart({ GENTLE_PI_AGENTS_CHILD: "1", [CHILD_SKILLS_ALLOWLIST_ENV]: '["pkg-skill"]' });
	const e = { systemPromptOptions: { skills: [{ name: "a" }, "junk", null, { sourceInfo: { scope: "project" } }, { name: "pkg-skill", sourceInfo: { scope: "user" } }] } };
	await assert.doesNotReject(async () => handler(e, {}));
	assert.deepEqual(e.systemPromptOptions.skills, [{ sourceInfo: { scope: "project" } }, { name: "pkg-skill", sourceInfo: { scope: "user" } }]);
});

test("a malformed allowlist value leaves the skills list untouched without a catalog flag", async () => {
	const handler = beforeAgentStart({ GENTLE_PI_AGENTS_CHILD: "1", [CHILD_SKILLS_ALLOWLIST_ENV]: "not-json" });
	const e = scopedEvent();
	await handler(e, {});
	assert.deepEqual(e.systemPromptOptions.skills.map((skill: SkillEntry) => skill.name), ["pkg-skill", "user-skill", "project-skill"]);
});

// Orchestrator (primary session) scoping: the same rule as children, read per
// call from skills-scope.json, so edits apply without a restart.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { skillsScopeFilePath } from "../lib/agent-skills-scope.ts";

const scopeRoot = mkdtempSync(join(tmpdir(), "gentle-orchestrator-skills-scope-"));
after(() => rmSync(scopeRoot, { recursive: true, force: true }));

function writeScope(scope: unknown): void {
	writeFileSync(join(scopeRoot, "skills-scope.json"), scope === undefined ? "{}" : JSON.stringify(scope));
}

async function namesWith(env: NodeJS.ProcessEnv): Promise<string[]> {
	const e = scopedEvent();
	await beforeAgentStart(env)(e, {});
	return e.systemPromptOptions.skills.map((skill: SkillEntry) => skill.name);
}

test("the primary session filters globals by the orchestrator allowlist and keeps project skills in place", async () => {
	writeScope({ orchestrator: ["user-skill"] });
	const env = { GENTLE_PI_AGENTS_CHILD: "0", GENTLE_AGENT_SKILLS_SCOPE_FILE: join(scopeRoot, "skills-scope.json") };
	const e = scopedEvent();
	const skills = e.systemPromptOptions.skills;
	assert.equal(await beforeAgentStart(env)(e, {}), undefined);
	assert.equal(e.systemPromptOptions.skills, skills, "the same list is filtered in place");
	assert.deepEqual(e.systemPromptOptions.skills.map((skill: SkillEntry) => skill.name), ["user-skill", "project-skill"], "the unnamed package skill is dropped, the project skill survives");
});

test("the primary session without the child marker also filters, and GENTLE_PI_AGENTS_CHILD=1 wins", async () => {
	writeScope({ orchestrator: ["user-skill"] });
	const file = { GENTLE_AGENT_SKILLS_SCOPE_FILE: join(scopeRoot, "skills-scope.json") };
	assert.deepEqual(await namesWith(file), ["user-skill", "project-skill"], "no child marker means a primary session");
	assert.deepEqual(await namesWith({ ...file, GENTLE_PI_AGENTS_CHILD: "1" }), ["pkg-skill", "user-skill", "project-skill"], "a child keeps its catalog");
});

test("an orchestrator allowlist of none keeps only project skills", async () => {
	writeScope({ orchestrator: "none" });
	assert.deepEqual(await namesWith({ GENTLE_AGENT_SKILLS_SCOPE_FILE: join(scopeRoot, "skills-scope.json") }), ["project-skill"]);
});

test("a missing, malformed, or keyless scope file leaves the primary catalog untouched", async () => {
	const file = { GENTLE_AGENT_SKILLS_SCOPE_FILE: join(scopeRoot, "skills-scope.json") };
	rmSync(join(scopeRoot, "skills-scope.json"), { force: true });
	assert.deepEqual(await namesWith(file), ["pkg-skill", "user-skill", "project-skill"], "missing file");
	writeFileSync(join(scopeRoot, "skills-scope.json"), "{ not json");
	assert.deepEqual(await namesWith(file), ["pkg-skill", "user-skill", "project-skill"], "malformed JSON");
	writeScope({ orchestrator: 42 });
	assert.deepEqual(await namesWith(file), ["pkg-skill", "user-skill", "project-skill"], "orchestrator value is neither an array nor none");
	writeScope({});
	assert.deepEqual(await namesWith(file), ["pkg-skill", "user-skill", "project-skill"], "no orchestrator key");
});

test("the scope file is re-read on every before_agent_start call", async () => {
	const file = { GENTLE_AGENT_SKILLS_SCOPE_FILE: join(scopeRoot, "skills-scope.json") };
	writeScope({ orchestrator: "none" });
	assert.deepEqual(await namesWith(file), ["project-skill"]);
	writeScope({ orchestrator: ["pkg-skill", "user-skill"] });
	assert.deepEqual(await namesWith(file), ["pkg-skill", "user-skill", "project-skill"], "the edit applies without a restart");
	assert.deepEqual(await namesWith(file), ["pkg-skill", "user-skill", "project-skill"]);
});

test("the scope file never throws into the hook, whatever its contents", async () => {
	const file = { GENTLE_AGENT_SKILLS_SCOPE_FILE: join(scopeRoot, "skills-scope.json") };
	writeScope({ orchestrator: { nested: true } });
	const e = { systemPromptOptions: null };
	await assert.doesNotReject(async () => beforeAgentStart(file)(e, {}));
});

test("the scope file path resolves from the agent directory when no explicit absolute path is set", () => {
	assert.equal(skillsScopeFilePath({ GENTLE_AGENT_SKILLS_SCOPE_FILE: "/tmp/scope.json" }), "/tmp/scope.json", "absolute override wins");
	assert.equal(skillsScopeFilePath({ GENTLE_AGENT_SKILLS_SCOPE_FILE: "relative.json", PI_CODING_AGENT_DIR: "/pi/agent" }), join("/pi/agent", "skills-scope.json"), "a relative override is ignored");
	assert.equal(skillsScopeFilePath({ PI_CODING_AGENT_DIR: "/pi/agent" }), join("/pi/agent", "skills-scope.json"));
	assert.equal(skillsScopeFilePath({}), join(homedir(), ".pi", "agent", "skills-scope.json"), "default agent dir");
});
