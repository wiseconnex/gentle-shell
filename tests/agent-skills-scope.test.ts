import assert from "node:assert/strict";
import test, { after } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	parseSkillsAllowlistEnv,
	parseSkillsScopeFile,
	scopePiSkillCatalog,
	skillsScopeFilePath,
} from "../lib/agent-skills-scope.ts";

// Unit coverage for lib/agent-skills-scope.ts: the child allowlist env parser,
// the in-place catalog filter, and the orchestrator's skills-scope.json reader.

test("parseSkillsAllowlistEnv keeps only non-empty string names, undefined on anything else", () => {
	assert.equal(parseSkillsAllowlistEnv(undefined), undefined);
	assert.equal(parseSkillsAllowlistEnv(""), undefined);
	assert.equal(parseSkillsAllowlistEnv("   "), undefined);
	assert.deepEqual(parseSkillsAllowlistEnv('["a", "b"]'), new Set(["a", "b"]));
	assert.deepEqual(parseSkillsAllowlistEnv('["a", "", 3, null]'), new Set(["a"]));
	assert.equal(parseSkillsAllowlistEnv('"a"'), undefined);
	assert.equal(parseSkillsAllowlistEnv('{"a":1}'), undefined);
	assert.equal(parseSkillsAllowlistEnv("not-json"), undefined);
});

function catalog(): { options: { skills: unknown[] }; skills: unknown[] } {
	const skills = [
		{ name: "pkg-skill", sourceInfo: { scope: "user", origin: "package" } },
		{ name: "user-skill", sourceInfo: { scope: "user", origin: "top-level" } },
		{ name: "project-skill", sourceInfo: { scope: "project" } },
	];
	return { options: { skills }, skills };
}

test("scopePiSkillCatalog filters in place, keeps project skills and named entries", () => {
	const { options, skills } = catalog();
	scopePiSkillCatalog(options, new Set(["user-skill"]));
	assert.equal(options.skills, skills, "the same array identity is preserved");
	assert.deepEqual(options.skills, [{ name: "user-skill", sourceInfo: { scope: "user", origin: "top-level" } }, { name: "project-skill", sourceInfo: { scope: "project" } }]);
});

test("scopePiSkillCatalog with an empty allowlist keeps only project skills", () => {
	const { options } = catalog();
	scopePiSkillCatalog(options, new Set());
	assert.deepEqual((options.skills as { name: string }[]).map(skill => skill.name), ["project-skill"]);
});

test("scopePiSkillCatalog drops malformed entries but never project-scoped ones", () => {
	const options = { skills: [{ name: "a" }, "junk", null, { sourceInfo: { scope: "project" } }, { name: "pkg", sourceInfo: { scope: "user" } }] };
	scopePiSkillCatalog(options, new Set(["pkg"]));
	assert.deepEqual(options.skills, [{ sourceInfo: { scope: "project" } }, { name: "pkg", sourceInfo: { scope: "user" } }]);
});

test("scopePiSkillCatalog is a no-op on missing or malformed options", () => {
	for (const options of [undefined, null, {}, { skills: "x" }, { skills: null }]) {
		scopePiSkillCatalog(options as never, new Set(["a"]));
	}
});

const scopeRoot = mkdtempSync(join(tmpdir(), "gentle-agent-skills-scope-"));
after(() => rmSync(scopeRoot, { recursive: true, force: true }));
const scopePath = join(scopeRoot, "skills-scope.json");

test("parseSkillsScopeFile reads the allowlist and treats none as an empty set", () => {
	writeFileSync(scopePath, JSON.stringify({ orchestrator: ["a", "b"] }));
	assert.deepEqual(parseSkillsScopeFile(scopePath), new Set(["a", "b"]));
	writeFileSync(scopePath, JSON.stringify({ orchestrator: "none" }));
	assert.deepEqual(parseSkillsScopeFile(scopePath), new Set());
	writeFileSync(scopePath, JSON.stringify({ orchestrator: ["a", "", 5] }));
	assert.deepEqual(parseSkillsScopeFile(scopePath), new Set(["a"]));
});

test("parseSkillsScopeFile returns undefined for a missing, unreadable, malformed, or keyless file", () => {
	assert.equal(parseSkillsScopeFile(join(scopeRoot, "absent.json")), undefined);
	writeFileSync(scopePath, "{ not json");
	assert.equal(parseSkillsScopeFile(scopePath), undefined);
	writeFileSync(scopePath, JSON.stringify({}));
	assert.equal(parseSkillsScopeFile(scopePath), undefined);
	writeFileSync(scopePath, JSON.stringify({ orchestrator: 42 }));
	assert.equal(parseSkillsScopeFile(scopePath), undefined);
	writeFileSync(scopePath, JSON.stringify({ orchestrator: "everything" }));
	assert.equal(parseSkillsScopeFile(scopePath), undefined);
	writeFileSync(scopePath, JSON.stringify([1, 2]));
	assert.equal(parseSkillsScopeFile(scopePath), undefined);
	writeFileSync(scopePath, "");
	assert.equal(parseSkillsScopeFile(scopePath), undefined);
});

test("parseSkillsScopeFile never throws on exotic file contents", () => {
	writeFileSync(scopePath, "\u0000\u00ff\u2300");
	assert.doesNotThrow(() => parseSkillsScopeFile(scopePath));
});

test("skillsScopeFilePath honors the explicit absolute override and the agent dir chain", () => {
	assert.equal(skillsScopeFilePath({ GENTLE_AGENT_SKILLS_SCOPE_FILE: "/tmp/scope.json" }), "/tmp/scope.json");
	assert.equal(
		skillsScopeFilePath({ GENTLE_AGENT_SKILLS_SCOPE_FILE: "relative.json", PI_CODING_AGENT_DIR: "/pi/agent" }),
		join("/pi/agent", "skills-scope.json"),
		"a relative override is ignored",
	);
	assert.equal(skillsScopeFilePath({ PI_CODING_AGENT_DIR: "/pi/agent" }), join("/pi/agent", "skills-scope.json"));
	assert.equal(skillsScopeFilePath({ GENTLE_PI_AGENT_HOME: "/agent-home" }), join("/agent-home", "skills-scope.json"));
	assert.equal(skillsScopeFilePath({}), join(homedir(), ".pi", "agent", "skills-scope.json"));
});

test("GENTLE_PI_AGENT_HOME wins over PI_CODING_AGENT_DIR when both are set", () => {
	assert.equal(
		skillsScopeFilePath({ GENTLE_PI_AGENT_HOME: "/agent-home", PI_CODING_AGENT_DIR: "/pi/agent" }),
		join("/agent-home", "skills-scope.json"),
	);
});
