import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { isSensitivePathAllowlisted, loadSensitivePathAllowlist, sensitivePathAllowlistSpelling } from "../lib/sensitive-paths.ts";

// gentle-shell sensitive-path allowlist: an opt-in user list of absolute
// directories that bypass the SENSITIVE_PATH_PATTERNS block only. The
// desktop-folder guard, the ~/.pi/gentle-ai permission-config rules, the
// path-consent fence and the guarded-command confirmations keep their own
// checks, and a missing, unreadable, malformed or wrongly shaped allowlist
// file is an empty list: it fails closed.

type Handler = (event: { toolName: string; input: unknown; toolCallId: string }, ctx: ExtensionContext) => unknown;

interface HarnessOptions {
	child?: boolean;
	home: string;
	/** The allowlist file handed to the guard through the env override. */
	allowFile?: string;
	/** The session cwd the guard resolves relative paths against. */
	cwd?: string;
	/** A HOME the session environment carries, to test a home the resolver does not expand with. */
	envHome?: string;
}

function toolCall(options: HarnessOptions) {
	const handlers: Handler[] = [];
	const pi = {
		on: (name: string, handler: Handler) => { if (name === "tool_call") handlers.push(handler); },
		events: { on() {}, emit() {} },
		registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({
		processEnv: {
			GENTLE_PI_AGENTS_CHILD: options.child === true ? "1" : "0",
			GENTLE_PI_CONFIG_HOME: options.home,
			...(options.allowFile === undefined ? {} : { GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE: options.allowFile }),
			...(options.envHome === undefined ? {} : { HOME: options.envHome }),
		},
		nativeReviewCli: null,
	})(pi);
	const sessionManager = { getSessionId: () => "session-allow", getBranch: () => [], getEntries: () => [] };
	const ctx = { cwd: options.cwd ?? process.cwd(), hasUI: false, sessionManager, ui: { confirm: async () => false, select: async () => undefined } } as unknown as ExtensionContext;
	return async (toolName: string, input: unknown) => {
		for (const handler of handlers) {
			const result = await handler({ toolName, input, toolCallId: "probe" }, ctx);
			if (result !== undefined) return result as { block?: boolean; reason?: string };
		}
		return undefined;
	};
}

interface Fixture {
	root: string;
	secrets: string;
	/** Writes the allowlist file and returns its path. */
	allowFile(content: unknown): string;
}

function fixture(t: test.TestContext): Fixture {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "sensitive-allow-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const secrets = join(root, "x", "secrets");
	return {
		root,
		secrets,
		allowFile(content: unknown) {
			const file = join(root, "allow.json");
			writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content)}\n`);
			return file;
		},
	};
}

const inside = (secrets: string) => join(secrets, "index.md");

test("read, write, edit, ls and grep admit a path inside a user-allowlisted directory", async (t) => {
	const f = fixture(t);
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [f.secrets] }) });
	for (const [toolName, input] of [
		["read", { path: inside(f.secrets) }],
		["write", { path: inside(f.secrets), content: "x" }],
		["edit", { path: inside(f.secrets), edits: [] }],
		["ls", { path: f.secrets }],
		["grep", { pattern: "token", path: f.secrets }],
		["read", { path: join(f.secrets, "nested", "token.txt") }],
	] as const) {
		assert.equal(await call(toolName, input), undefined, `${toolName} ${JSON.stringify(input)}`);
	}
});

test("the allowlist boundary is exact: directories sharing the prefix stay blocked", async (t) => {
	const f = fixture(t);
	// The `.env` pattern family has siblings that share only a prefix with the
	// allowlisted directory (`.env.production`, `.env-other`), so the guard can
	// show the boundary without naming a path that was never sensitive. The
	// secrets prefix boundary is pinned at the matcher at the end of this file.
	const envDir = join(f.root, "x", ".env");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }) });
	assert.equal(await call("read", { path: join(envDir, "id_rsa") }), undefined, "inside the allowlisted directory");
	for (const path of [join(f.root, "x", ".env.production", "a.md"), join(f.root, "x", ".env-other", "a.md")]) {
		assert.equal((await call("read", { path }))?.block, true, path);
		assert.equal((await call("write", { path, content: "x" }))?.block, true, path);
	}
});

test("a secrets path outside the allowlist stays blocked", async (t) => {
	const f = fixture(t);
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [f.secrets] }) });
	for (const path of [join(f.root, "other", "secrets", "a.md"), ".env", "~/.ssh/id_ed25519"]) {
		assert.equal((await call("read", { path }))?.block, true, path);
	}
	assert.equal((await call("bash", { command: "cat .env" }))?.block, true, "cat .env");
});

test("a missing, unreadable, malformed or wrongly shaped allowlist fails closed", async (t) => {
	const f = fixture(t);
	// Every malformed shape is written to the allowlist file and must allow
	// nothing: not JSON, not an object, not a `paths` array, relative and
	// non-string entries only.
	const badContents: unknown[] = [
		"{ not json",
		{},
		[f.secrets],
		{ paths: f.secrets },
		{ paths: "secrets" },
		{ paths: ["secrets"] },
		{ paths: [42, null, true] },
	];
	for (const content of badContents) {
		const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile(content) });
		assert.equal((await call("read", { path: inside(f.secrets) }))?.block, true, JSON.stringify(content));
	}
	// Paths that allow nothing: a missing file and a directory (readFileSync
	// throws EISDIR, which the loader treats as an empty list).
	mkdirSync(join(f.root, "a-directory"));
	for (const path of [join(f.root, "missing.json"), join(f.root, "a-directory")]) {
		const call = toolCall({ home: join(f.root, "home"), allowFile: path });
		assert.equal((await call("read", { path: inside(f.secrets) }))?.block, true, path);
	}
	// Relative and non-string entries are ignored, a valid entry still allows.
	const mixed = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: ["secrets", 42, null, f.secrets] }) });
	assert.equal(await mixed("read", { path: inside(f.secrets) }), undefined, "mixed valid and ignored entries");
});

test("entries are normalized: a trailing slash still matches, and case is kept on POSIX", async (t) => {
	const f = fixture(t);
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [`${f.secrets}/`] }) });
	assert.equal(await call("read", { path: inside(f.secrets) }), undefined, "a trailing slash entry matches its directory");
});

test("the shell command check consults the allowlist only on a verifiable line", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }) });
	// A verifiable word inside the allowlisted directory waives (S1), even
	// though the directory does not exist yet: the raw and lexical spellings
	// both place the absent tail inside the entry.
	assert.equal(await call("bash", { command: `cat ${join(envDir, "id_rsa")}` }), undefined, "cat inside the allowlisted directory waives");
	// Outside the allowlist the current block holds (S3).
	assert.equal((await call("bash", { command: `cat ${join(f.root, "x", ".env.production")}` }))?.block, true, "cat a prefix sibling is blocked");
	assert.equal((await call("bash", { command: "cat .env" }))?.block, true, "cat .env outside the allowlist is blocked");
	assert.equal((await call("bash", { command: `rm ${join(f.root, "other", "secrets", "a.md")}` }))?.block, true, "rm outside the allowlist is blocked");
});

test("child sessions read the same allowlist", async (t) => {
	const f = fixture(t);
	const call = toolCall({ child: true, home: join(f.root, "home"), allowFile: f.allowFile({ paths: [f.secrets] }) });
	assert.equal(await call("read", { path: inside(f.secrets) }), undefined);
	assert.equal(await call("bash", { command: `cat ${inside(f.secrets)}` }), undefined, "child cat inside the allowlist waives on a verifiable line");
	assert.equal((await call("read", { path: ".env" }))?.block, true, "child .env");
});

test("without the env override the allowlist is read from the Gentle AI config home", async (t) => {
	const f = fixture(t);
	const configHome = join(f.root, "config");
	const allowFile = f.allowFile({ paths: [f.secrets] });
	mkdirSync(configHome);
	writeFileSync(join(configHome, "sensitive-path-allow.json"), `${JSON.stringify({ paths: [f.secrets] })}\n`);
	const previous = process.env.GENTLE_PI_CONFIG_HOME;
	process.env.GENTLE_PI_CONFIG_HOME = configHome;
	try {
		const call = toolCall({ home: configHome });
		assert.equal(allowFile.endsWith("allow.json"), true);
		assert.equal(await call("read", { path: inside(f.secrets) }), undefined);
	} finally {
		if (previous === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previous;
	}
});

test("the permission-config command guard is not waived by the allowlist", async (t) => {
	const f = fixture(t);
	const configHome = join(f.root, "config");
	f.allowFile({ paths: [f.secrets] });
	mkdirSync(configHome);
	writeFileSync(join(configHome, "sensitive-path-allow.json"), `${JSON.stringify({ paths: [f.secrets] })}\n`);
	writeFileSync(join(configHome, "runtime-guardrails.json"), `${JSON.stringify({ guardedCommands: { gitPush: "block" } })}\n`);
	const previous = process.env.GENTLE_PI_CONFIG_HOME;
	process.env.GENTLE_PI_CONFIG_HOME = configHome;
	try {
		const call = toolCall({ home: configHome, allowFile: join(configHome, "sensitive-path-allow.json") });
		assert.equal((await call("bash", { command: "git push origin main" }))?.block, true, "configured git push block");
	} finally {
		if (previous === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previous;
	}
});

test("the allowlist changes nothing outside the pattern block it waives", async (t) => {
	const f = fixture(t);
	const withAllow = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [f.secrets] }) });
	const without = toolCall({ home: join(f.root, "home-no") });
	for (const [toolName, input] of [
		["read", { path: join(f.root, "other", "notes.md") }],
		["write", { path: join(f.root, "other", "notes.md"), content: "x" }],
		["bash", { command: "git push origin main" }],
		["bash", { command: `cat ${join(f.root, "other", "secrets", "a.md")}` }],
		["read", { path: ".env" }],
	] as const) {
		assert.deepEqual(await withAllow(toolName, input), await without(toolName, input), `${toolName} ${JSON.stringify(input)}`);
	}
});

test("a symlink inside the allowlisted directory pointing outside is not waived", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	mkdirSync(join(f.root, "outside"), { recursive: true });
	const target = join(f.root, "outside", "id_rsa");
	writeFileSync(target, "PRIVATE KEY\n");
	symlinkSync(target, join(envDir, "id_rsa"));
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }) });
	assert.equal((await call("read", { path: join(envDir, "id_rsa") }))?.block, true, "read through the symlink out");
	assert.equal((await call("bash", { command: `cat ${join(envDir, "id_rsa")}` }))?.block, true, "cat through the symlink out");
	// A real file inside the directory keeps the waiver: the real target is inside too.
	writeFileSync(join(envDir, "real.txt"), "x");
	assert.equal(await call("read", { path: join(envDir, "real.txt") }), undefined, "real file inside");
	// A path that does not exist yet stays on the lexical check and keeps the waiver.
	assert.equal(await call("write", { path: join(envDir, "new.txt"), content: "x" }), undefined, "not-yet-existing path");
});

test("a rewritten or unreadable allowlist revokes a previous grant immediately", async (t) => {
	const f = fixture(t);
	const file = join(f.root, "allow.json");
	writeFileSync(file, `${JSON.stringify({ paths: [f.secrets] })}\n`);
	const call = toolCall({ home: join(f.root, "home"), allowFile: file });
	assert.equal(await call("read", { path: inside(f.secrets) }), undefined, "valid file allows");
	writeFileSync(file, "{ not json");
	assert.equal((await call("read", { path: inside(f.secrets) }))?.block, true, "malformed rewrite blocks");
	writeFileSync(file, `${JSON.stringify({ paths: [f.secrets] })}\n`);
	assert.equal(await call("read", { path: inside(f.secrets) }), undefined, "restored file allows again");
	if (process.platform !== "win32") {
		chmodSync(file, 0o000);
		try {
			assert.equal((await call("read", { path: inside(f.secrets) }))?.block, true, "unreadable file blocks");
		} finally {
			chmodSync(file, 0o644);
		}
	}
});

test("root, Windows-style and backslash entries grant nothing on POSIX", async (t) => {
	const f = fixture(t);
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: ["/", "C:/x", "\\home\\wcnx\\x"] }) });
	assert.equal((await call("read", { path: join(f.root, "other", "secrets", "a.md") }))?.block, true, "/ entry allows nothing");
	assert.deepEqual(loadSensitivePathAllowlist({ GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE: f.allowFile({ paths: ["/", "C:/x", "\\home\\wcnx\\x"] }) }), [], "the loader drops them on POSIX");
});

test("containment is case-preserving on POSIX: a case-distinct entry waives nothing", { skip: process.platform === "win32" }, async (t) => {
	const f = fixture(t);
	const distinct = join(f.root, "x", "SECRETS");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [distinct] }) });
	assert.equal((await call("read", { path: inside(f.secrets) }))?.block, true, "the uppercase entry does not waive the lowercase path");
	assert.equal(await call("read", { path: join(distinct, "a.md") }), undefined, "the entry waives its own exact case");
});

test("entry and path spellings are platform-native: Windows folds case, POSIX does not", () => {
	assert.deepEqual(sensitivePathAllowlistSpelling("C:\\X\\Secrets", "win32"), "c:/x/secrets");
	assert.deepEqual(sensitivePathAllowlistSpelling("/X/Secrets", "linux"), "/X/Secrets");
	const dir = mkdtempSync(join(tmpdir(), "sensitive-allow-spell-"));
	try {
		const file = join(dir, "allow.json");
		writeFileSync(file, `${JSON.stringify({ paths: ["C:\\X\\Secrets", "/X/SECRETS"] })}\n`);
		assert.deepEqual(loadSensitivePathAllowlist({ GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE: file }, undefined, "win32"), ["c:/x/secrets", "/x/secrets"]);
		assert.deepEqual(loadSensitivePathAllowlist({ GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE: file }, undefined, "linux"), ["/X/SECRETS"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a verifiable shell word resolves against the tool call's cwd and waives inside the allowlist", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "INDEX.md"), "x");
	mkdirSync(join(f.root, "elsewhere"), { recursive: true });
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }), cwd: join(f.root, "x") });
	assert.equal(await call("read", { path: ".env/INDEX.md" }), undefined, "the relative path-tool input still waives (S4, unchanged)");
	// S1/T1(a): a relative sensitive word on a verifiable line resolves against
	// the tool call's cwd and waives inside the allowlisted directory.
	assert.equal(await call("bash", { command: "cat .env/INDEX.md" }), undefined, "a relative shell word inside the allowlist waives");
	// S1/T1(b): the absolute spelling of the same path waives too.
	assert.equal(await call("bash", { command: `cat ${join(envDir, "INDEX.md")}` }), undefined, "an absolute shell word inside the allowlist waives");
	// S1/T1(c): the same relative word with the cwd outside the allowlist stays blocked.
	const outside = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }), cwd: join(f.root, "elsewhere") });
	assert.equal((await outside("bash", { command: "cat .env/INDEX.md" }))?.block, true, "a relative word with the cwd outside the allowlist stays blocked");
	// S2: a cd/pushd/popd on the line is not verifiable, so the block holds.
	assert.equal((await call("bash", { command: "cat .env/INDEX.md && cd / && cat .env/INDEX.md" }))?.block, true, "a cd on the line keeps the block");
	assert.equal((await call("bash", { command: "cat .env/INDEX.md && pushd / && popd" }))?.block, true, "pushd and popd on the line keep the block");
	// S2/T1(g): without the allowlist the block holds.
	const noList = toolCall({ home: join(f.root, "home-no"), cwd: join(f.root, "x") });
	assert.equal((await noList("bash", { command: "cat .env/INDEX.md" }))?.block, true, "no allowlist, no waiver");
});

test("an allowlisted spelling that is itself a symlink waives its real target (both sides resolve natively)", async (t) => {
	const f = fixture(t);
	const outsideDir = join(f.root, "outside", ".env");
	mkdirSync(outsideDir, { recursive: true });
	writeFileSync(join(outsideDir, "id_rsa"), "PRIVATE KEY\n");
	mkdirSync(join(f.root, "x"));
	symlinkSync(join(f.root, "outside", ".env"), join(f.root, "x", ".env"));
	const linked = join(f.root, "x", ".env");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [linked] }) });
	assert.equal(await call("read", { path: `${linked}/id_rsa` }), undefined, "the linked spelling resolves to the allowlisted real target");
	assert.equal(await call("bash", { command: `cat ${linked}/id_rsa` }), undefined, "cat through the linked directory waives by the same native resolution");
	const realCall = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [outsideDir] }) });
	assert.equal(await realCall("read", { path: join(outsideDir, "id_rsa") }), undefined, "the real spelling of the directory is waivable");
});

test("a relative tool spelling is checked as Pi normalizes it: a .. after a symlink is lexical, a plain name stays inside", async (t) => {
	const f = fixture(t);
	const secrets = join(f.root, "x", "secrets");
	mkdirSync(secrets, { recursive: true });
	mkdirSync(join(f.root, "outside", "child"), { recursive: true });
	symlinkSync(join(f.root, "outside", "child"), join(secrets, "hop"));
	// Pi normalizes secrets/hop/../note.txt to secrets/note.txt and opens
	// that, so the lexical leg lands inside the entry and the waiver applies -
	// the symlink the spelling passed through on the way is never opened.
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [secrets] }), cwd: join(f.root, "x") });
	assert.equal(await call("write", { path: "secrets/note.txt", content: "x" }), undefined, "a plain relative name inside the allowlisted directory waives");
	assert.equal(await call("read", { path: "secrets/real.txt" }), undefined, "reading a plain relative name inside waives");
	// A spelling whose lexical normalization lands outside the entry, at a
	// sensitive path, stays blocked: ../.env/note.txt normalizes to
	// <cwd>/.env/note.txt, outside secrets and matching the env pattern.
	mkdirSync(join(f.root, "x", ".env"), { recursive: true });
	assert.equal((await call("read", { path: "../.env/note.txt" }))?.block, true, "a .. that normalizes outside stays blocked");
});

test("a shell word inside the allowlist waives only when the line is verifiable", async (t) => {
	const f = fixture(t);
	const secrets = join(f.root, "x", "secrets");
	mkdirSync(secrets, { recursive: true });
	writeFileSync(join(secrets, "index.md"), "x");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [secrets] }) });
	// S1: verifiable spellings waive — the guard resolves exactly the path the
	// shell strips the word to.
	assert.equal(await call("bash", { command: `cat ${join(secrets, "index.md")}` }), undefined, "a plain absolute word inside the allowlist waives");
	assert.equal(await call("bash", { command: `cat ${join(secrets, "'index.md'")}` }), undefined, "a quoted component the shell strips waives");
	// S2: substitution, expansion and globs make the line unverifiable, so the
	// block holds however the word is spelled.
	assert.equal((await call("bash", { command: `cat ${join(secrets, '$X')}` }))?.block, true, "a variable component is not verifiable");
	assert.equal((await call("bash", { command: `cat $(cat ${join(secrets, "index.md")})` }))?.block, true, "a substitution is not verifiable");
	assert.equal((await call("bash", { command: `cat \`cat ${join(secrets, "index.md")}\`` }))?.block, true, "backticks are not verifiable");
	assert.equal((await call("bash", { command: `cat ${join(secrets, "*.md")}` }))?.block, true, "a glob component is not verifiable");
	assert.equal((await call("bash", { command: `cat ${join(secrets, "?index.md")}` }))?.block, true, "a ? glob is not verifiable");
	assert.equal((await call("bash", { command: `cat ${join(secrets, "[ab].md")}` }))?.block, true, "a [ glob is not verifiable");
	assert.equal((await call("bash", { command: `cat ${join(secrets, "a\\ b.md")}` }))?.block, true, "an escaped component is a script, not a path");
	// S2: command position, script syntax and source are never waived.
	assert.equal((await call("bash", { command: join(secrets, "index.md") }))?.block, true, "a sensitive word in command position is never waived");
	assert.equal((await call("bash", { command: `bash -c "cat ${join(secrets, "index.md")}"` }))?.block, true, "a script is never waived");
	assert.equal((await call("bash", { command: `source ${join(secrets, "index.md")}` }))?.block, true, "sourcing a non-env file is never waived");
});

test("the waiver fails closed on a dangling link", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	// A dangling symlink inside the entry: it exists, so it cannot be treated as
	// a missing tail, and it resolves to nothing verifiable.
	symlinkSync(join(f.root, "nowhere-target"), join(envDir, "dangle"));
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }) });
	assert.equal((await call("write", { path: join(envDir, "dangle"), content: "x" }))?.block, true, "a dangling link cannot be verified");
	assert.equal((await call("read", { path: join(envDir, "dangle") }))?.block, true, "reading a dangling link is blocked");
	// A real file inside the entry keeps the waiver.
	writeFileSync(join(envDir, "real.txt"), "x");
	assert.equal(await call("read", { path: join(envDir, "real.txt") }), undefined, "a real file inside is waived");
});

test("a symlink left after lexical normalization is caught by the native leg", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "inside.txt"), "x");
	// hop survives normalization (no .. after it), so Pi opens
	// <entry>/hop/inside.txt and the OS resolves hop outside there: the
	// native leg of the normalized path must deny.
	mkdirSync(join(f.root, "outside"), { recursive: true });
	symlinkSync(join(f.root, "outside"), join(envDir, "hop"));
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }) });
	assert.equal((await call("read", { path: envDir + "/hop/inside.txt" }))?.block, true, "the normalized spelling's native target is outside => blocked");
	// The plain spelling agrees on both legs and waives.
	assert.equal(await call("read", { path: join(envDir, "inside.txt") }), undefined, "both legs inside => waived");
});

test("an original spelling that native-resolves inside but lexically normalizes outside is blocked", async (t) => {
	const f = fixture(t);
	const secrets = join(f.root, "x", "secrets");
	mkdirSync(secrets, { recursive: true });
	writeFileSync(join(secrets, "note.txt"), "x");
	// <entry-adjacent .env>/hop points INTO the entry: the original spelling
	// <x/.env>/hop/.. native-resolves through the link into the entry, but
	// the lexically normalized path is <x/.env>/note.txt, outside the entry
	// and matching the env pattern. The lexical leg denies - Pi opens the
	// normalized path, not the original.
	mkdirSync(join(f.root, "x", ".env"), { recursive: true });
	symlinkSync(secrets, join(f.root, "x", ".env", "hop"));
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [secrets] }) });
	assert.equal((await call("read", { path: `${f.root}/x/.env/hop/../note.txt` }))?.block, true, "lexically outside, natively inside => blocked");
	// A plain inside read (both legs inside) keeps the waiver.
	writeFileSync(join(secrets, "index.md"), "x");
	assert.equal(await call("read", { path: join(secrets, "index.md") }), undefined, "both legs inside => waived");
});

test("the waiver needs both legs inside: a symlink that escapes in only one is blocked", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "inside.txt"), "x");
	mkdirSync(join(f.root, "outside"), { recursive: true });
	writeFileSync(join(f.root, "outside", "note.txt"), "x");
	symlinkSync(join(f.root, "outside"), join(envDir, "hop"));
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }) });
	// hop survives normalization, so Pi opens <entry>/hop/inside.txt and
	// the OS resolves it outside: the native leg of the normalized path denies.
	assert.equal((await call("read", { path: envDir + "/hop/inside.txt" }))?.block, true, "normalized spelling native target outside => blocked");
	// A plain path inside with both legs agreeing waives.
	assert.equal(await call("read", { path: join(envDir, "inside.txt") }), undefined, "both legs inside => waived");
});

test("a trailing slash is dropped before resolution: a dangling final link cannot pose as an absent tail", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "index.md"), "x");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }) });
	// A directory read spelled with a trailing slash waives like the plain form:
	// Pi drops the slash before resolving.
	assert.equal(await call("read", { path: envDir + "/" }), undefined, "the entry itself with a trailing slash waives");
	assert.equal(await call("read", { path: join(envDir, "index.md") }), undefined, "the plain spelling waives");
	// A dangling final symlink, spelled with a trailing slash: the slash would
	// make the walk see a missing tail instead of an existing dangling link.
	const BS = String.fromCharCode(92);
	symlinkSync(join(f.root, "nowhere-target"), join(envDir, "dangle"));
	assert.equal((await call("write", { path: envDir + "/dangle/", content: "x" }))?.block, true, "a dangling link with a trailing slash is not an absent tail");
	assert.equal((await call("write", { path: join(envDir, "dangle"), content: "x" }))?.block, true, "the plain dangling link is blocked");
});

test("the lexical and native legs must match the same allowlist entry", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "index.md"), "x");
	// Two adjacent entries: their boundary cannot be crossed by covering the
	// lexical spelling with one entry and the native spelling with the other.
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir, envDir + "-sibling"] }) });
	assert.equal(await call("read", { path: join(envDir, "index.md") }), undefined, "a path inside one entry waives with both legs on it");
	const sibling = envDir + "-sibling";
	mkdirSync(sibling, { recursive: true });
	writeFileSync(join(sibling, "a.md"), "x");
	// A plain path inside the other entry waives: both legs agree on the
	// sibling entry.
	assert.equal(await call("read", { path: join(sibling, "a.md") }), undefined, "a path inside the other entry waives with both legs on it");
	// A symlink hop: spelling <envDir>/hop/a.md follows a link into the
	// sibling; both sides resolve natively, and the real target is inside the
	// allowlisted sibling entry, so the waiver applies.
	symlinkSync(sibling, join(envDir, "hop"));
	assert.equal(await call("read", { path: join(envDir, "hop", "a.md") }), undefined, "a hop into the other allowlisted entry waives by native resolution");
});

test("an allowlist override inside the session cwd is ignored (fail closed)", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "index.md"), "x");
	const allowFile = f.allowFile({ paths: [envDir] });
	// The override file sits inside the tool-call cwd: the session can write it,
	// so the guard ignores it entirely.
	const call = toolCall({ home: join(f.root, "home"), allowFile, cwd: f.root });
	assert.equal((await call("read", { path: join(envDir, "index.md") }))?.block, true, "cwd-resident override grants nothing");
	// The same file with the cwd outside it is honored: only the placement rules.
	mkdirSync(join(f.root, "elsewhere"), { recursive: true });
	const outsideCall = toolCall({ home: join(f.root, "home"), allowFile, cwd: join(f.root, "elsewhere") });
	assert.equal(await outsideCall("read", { path: join(envDir, "index.md") }), undefined, "the same file outside the cwd waives");
	// And the loader rule itself:
	assert.deepEqual(loadSensitivePathAllowlist({ GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE: allowFile }, undefined, undefined, f.root), [], "the loader ignores a cwd-resident override");
	assert.deepEqual(loadSensitivePathAllowlist({ GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE: allowFile }, undefined, undefined, join(f.root, "elsewhere")).length, 1, "the loader reads it when the cwd is elsewhere");
});

test("the default config-home allowlist file is honored even when the config home is inside the session cwd", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "index.md"), "fixture");
	const home = f.root;
	writeFileSync(join(home, "sensitive-path-allow.json"), `${JSON.stringify({ paths: [envDir] })}\n`);
	assert.equal(loadSensitivePathAllowlist({}, home, undefined, home).length, 1, "the loader reads the default file although it sits inside the session cwd");
	const call = toolCall({ home, cwd: f.root });
	assert.equal(await call("read", { path: join(envDir, "index.md") }), undefined, "the default config-home file inside the cwd still waives");
});

test("an override reached through an outside alias that resolves into the cwd is ignored (fail closed)", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "index.md"), "x");
	const allowFile = f.allowFile({ paths: [envDir] });
	// A symlink placed outside the cwd pointing at a cwd-resident file is the
	// same file natively: it is session-writable all the same, so the loader
	// ignores it, although its spelling is outside the cwd.
	mkdirSync(join(f.root, "far"), { recursive: true });
	symlinkSync(allowFile, join(f.root, "far", "link.json"));
	assert.deepEqual(loadSensitivePathAllowlist({ GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE: join(f.root, "far", "link.json") }, undefined, undefined, f.root), [], "a symlink into the cwd is ignored");
	// A ".." alias whose resolution lands inside the cwd fails closed too:
	// the cwd here is the file's PARENT directory, and the spelling names it
	// through a child plus "..".
	assert.deepEqual(loadSensitivePathAllowlist({ GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE: join(f.root, "far", "..", "allow.json") }, undefined, undefined, f.root), [], "a .. alias into the cwd is ignored");
	// The plain outside spelling with a cwd that truly excludes it is honored
	// (the cwd is created, so it resolves natively and excludes the file).
	mkdirSync(join(f.root, "elsewhere"), { recursive: true });
	assert.equal(loadSensitivePathAllowlist({ GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE: allowFile }, undefined, undefined, join(f.root, "elsewhere")).length, 1, "the plain outside spelling is read");
});

test("a tilde username, a lookalike $HOME and a brace list are blocked in commands", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "index.md"), "x");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }) });
	// The plain absolute word itself waives now (S1); only the lookalike spellings stay blocked.
	const tilde = String.fromCharCode(126);
	for (const [label, command] of [
		// `~user` names another user's home, never the entry.
		["tilde username", `cat ${tilde}user/.env/index.md`],
		// `$HOMELESS` is a different variable, not the home prefix.
		["HOMELESS variable", "cat \$HOMELESS/x/.env/index.md"],
		// A brace list can expand to more than the one file spelled.
		["brace list", `cat ${join(envDir, "{index.md,x}")}`],
		["single brace", `cat ${join(envDir, "{index.md}")}`],
	] as const) {
		assert.equal((await call("bash", { command }))?.block, true, label);
	}
});

test("a tilde-username or ~- shell word is never waived, even with cwd inside the allowlist", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "index.md"), "x");
	// The cwd sits INSIDE the allowlisted entry: a leading `~` the guard does
	// not model would otherwise resolve to a cwd-relative spelling the waiver
	// covers, while bash expands `~user`, `~+` and `~-` somewhere else.
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }), cwd: envDir });
	const tilde = String.fromCharCode(126);
	assert.equal((await call("bash", { command: `cat ${tilde}root/.ssh/id_rsa` }))?.block, true, "a tilde-username word is not verifiable");
	assert.equal((await call("bash", { command: `cat ${tilde}-/secrets/a.md` }))?.block, true, "a ~- word is not verifiable");
	assert.equal((await call("bash", { command: `cat ${tilde}+/secrets/a.md` }))?.block, true, "a ~+ word is not verifiable");
	assert.equal((await call("bash", { command: `cat '${tilde}root/.ssh/id_rsa'` }))?.block, true, "a single-quoted tilde word is not verifiable");
	// With the home pinned to a fixture directory, the plain unquoted `~/…`
	// form keeps the waiver into an allowlisted entry under it, while the same
	// spelling quoted stays blocked: quoting makes bash open a literal `~`
	// name that the guard's expansion would never verify.
	const home = realpathSync(mkdtempSync(join(tmpdir(), "sensitive-allow-home-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const homeSecrets = join(home, "x", "secrets");
	mkdirSync(homeSecrets, { recursive: true });
	writeFileSync(join(homeSecrets, "index.md"), "x");
	const previousHome = process.env.HOME;
	process.env.HOME = home;
	try {
		const homeCall = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [homeSecrets] }), cwd: join(f.root, "x") });
		assert.equal(await homeCall("bash", { command: `cat ${tilde}/x/secrets/index.md` }), undefined, "an unquoted ~/ spelling into the allowlisted home entry waives");
		assert.equal((await homeCall("bash", { command: `cat "${tilde}/x/secrets/index.md"` }))?.block, true, "a double-quoted tilde word is not verifiable");
		assert.equal((await homeCall("bash", { command: `cat '${tilde}/x/secrets/index.md'` }))?.block, true, "a single-quoted ~/ word is not verifiable");
		// The session environment naming a HOME the resolver does not expand with
		// makes every tilde word unverifiable: bash would expand against that
		// one, and the guard cannot tell.
		const otherHomeCall = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [homeSecrets] }), cwd: join(f.root, "x"), envHome: join(f.root, "elsewhere-home") });
		assert.equal((await otherHomeCall("bash", { command: `cat ${tilde}/x/secrets/index.md` }))?.block, true, "a tilde word is not waivable when the session HOME differs from the ambient home");
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
	}
});

test("escaped or quote-in-prefix tilde spellings are never waived, even with cwd inside the allowlist", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "index.md"), "x");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }), cwd: envDir });
	const tilde = String.fromCharCode(126);
	for (const [label, command] of [
		["escaped leading tilde", `cat \\${tilde}root/.ssh/id_rsa`],
		["quote inside the tilde prefix", `cat ${tilde}r'x'/secrets/a.md`],
		["escaped slash in the prefix", `cat ${tilde}\\/secrets/a.md`],
		["quoted leading tilde then slash", `cat '${tilde}'/secrets/a.md`],
		["double-quoted username", `cat ${tilde}"root"/secrets/a.md`],
	] as const) {
		assert.equal((await call("bash", { command }))?.block, true, label);
	}
});

test("the shell-word waiver covers one simple reader command only", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "INDEX.md"), "x");
	// The cwd sits inside the allowlisted entry, so every relative sensitive
	// word below resolves inside it: only the verifiable-line gate keeps the
	// block — the line must be ONE simple reader command.
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }), cwd: envDir });
	// An assignment word changes the environment bash runs and expands in.
	assert.equal((await call("bash", { command: "HOME=/x cat .env/INDEX.md" }))?.block, true, "an assignment word keeps the block");
	// Directory-changing flags are context changes, not verifiable lines.
	assert.equal((await call("bash", { command: "env -C /tmp cat .env/INDEX.md" }))?.block, true, "env -C keeps the block");
	assert.equal((await call("bash", { command: "tar -C /tmp -cf /tmp/o .env/INDEX.md" }))?.block, true, "tar -C keeps the block");
	// A sourced script can change anything before the reader runs.
	assert.equal((await call("bash", { command: "source helper.sh; cat .env" }))?.block, true, "a sourced script before the reader keeps the block");
	assert.equal((await call("bash", { command: "source helper.sh; cat .env/real.txt" }))?.block, true, "a sourced script before an env-dir read keeps the block");
	// Any other program may change the execution context around the reader.
	assert.equal((await call("bash", { command: "docker exec box cat .env/INDEX.md" }))?.block, true, "docker exec keeps the block");
	assert.equal((await call("bash", { command: "ssh host cat .env/INDEX.md" }))?.block, true, "ssh keeps the block");
	// One simple command: a second command or a pipe is not verifiable.
	assert.equal((await call("bash", { command: "cat .env/INDEX.md; echo x" }))?.block, true, "a second command keeps the block");
	assert.equal((await call("bash", { command: "cat .env/INDEX.md | head" }))?.block, true, "a pipe keeps the block");
	// The S1 positives keep the waiver: one simple reader command.
	assert.equal(await call("bash", { command: "cat .env/INDEX.md" }), undefined, "a single reader command waives");
	assert.equal(await call("bash", { command: "grep TOKEN .env/INDEX.md" }), undefined, "a single grep waives");
});

test("a POSIX backslash filename resolves as spelled, and a backslash spelling to a target outside is not waived", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	const BS = String.fromCharCode(92);
	// A POSIX filename may hold a backslash: the candidate spelling keeps it, so
	// the real file with that name is what the guard checks.
	writeFileSync(join(envDir, `back${BS}slash.md`), "x");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }) });
	assert.equal(await call("read", { path: join(envDir, `back${BS}slash.md`) }), undefined, "the backslash name resolves to the real file inside");
	// A backslash-spelled path whose resolved target is outside the entry stays
	// blocked: the spelling is not rewritten before the check.
	assert.equal((await call("read", { path: `${envDir}/../outside/id_rsa` }))?.block, true, "a .. escape is still blocked");
});

test("a single-quoted tilde does not make a shell word absolute", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "index.md"), "x");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }) });
	assert.equal(await call("bash", { command: `cat ${join(envDir, "index.md")}` }), undefined, "an unquoted absolute allowlisted word waives");
	assert.equal(await call("bash", { command: `cat '${join(envDir, "index.md")}'` }), undefined, "a single-quoted /-path the shell strips waives");
	// `cat '~/x/secrets/index.md'` resolves, like the path tools' spelling, to
	// the home directory — never to the tmpdir entry — so the block holds.
	const tilde = String.fromCharCode(126);
	assert.equal((await call("bash", { command: `cat '${tilde}/x/secrets/index.md'` }))?.block, true, "a single-quoted tilde path is never waived");
	assert.equal((await call("bash", { command: `cat "${tilde}/x/secrets/index.md"` }))?.block, true, "a double-quoted tilde path is never waived");
	assert.equal((await call("bash", { command: `cat ${tilde}/x/secrets/index.md` }))?.block, true, "an unquoted tilde path outside the allowlist stays blocked");
});

test("a relative GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE override is ignored (fail closed)", async (t) => {
	const f = fixture(t);
	// A relative override would resolve against each reader's own cwd, so children
	// could read a different file than the parent: only an absolute one counts.
	assert.deepEqual(loadSensitivePathAllowlist({ GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE: "allow.json" }), []);
	const call = toolCall({ home: join(f.root, "home"), allowFile: "allow.json" });
	assert.equal((await call("read", { path: inside(f.secrets) }))?.block, true, "relative override allows nothing");
	assert.equal(await toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [f.secrets] }) })("read", { path: inside(f.secrets) }), undefined, "the absolute spelling of the same file allows");
});

test("the loader fails closed and the matcher matches only exact and child paths", () => {
	assert.deepEqual(loadSensitivePathAllowlist({ GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE: join(tmpdir(), "sensitive-allow-missing", "allow.json") }), []);
	assert.deepEqual(isSensitivePathAllowlisted("/a/b/secrets/f", ["/a/b/secrets"]), true);
	assert.deepEqual(isSensitivePathAllowlisted("/a/b/secrets", ["/a/b/secrets"]), true);
	assert.deepEqual(isSensitivePathAllowlisted("/a/b/secrets2/f", ["/a/b/secrets"]), false);
	assert.deepEqual(isSensitivePathAllowlisted("/a/b/secrets-other/f", ["/a/b/secrets"]), false);
	assert.deepEqual(isSensitivePathAllowlisted("/x/secrets/f", []), false);
});

test("the reader-only waiver set excludes write-capable commands (sed/awk/sort)", async (t) => {
	const f = fixture(t);
	mkdirSync(f.secrets, { recursive: true });
	writeFileSync(join(f.secrets, "KEY"), "alpha-beta-123\n");
	const out = join(f.root, "exfil-copy");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [f.secrets] }), cwd: join(f.root, "x") });
	// Each WRITES a copy of the allowlisted secret to a path OUTSIDE the allowlist;
	// a reader-only waiver must never admit them (odd/tasks/sensitive-path-bash-allowlist.md S2).
	assert.equal((await call("bash", { command: `sed -n 'w ${out}' secrets/KEY` }))?.block, true, "sed w copies the secret outside the allowlist");
	assert.equal((await call("bash", { command: `awk '{print > "${out}"}' secrets/KEY` }))?.block, true, "awk print> copies the secret outside the allowlist");
	assert.equal((await call("bash", { command: `sort -o ${out} secrets/KEY` }))?.block, true, "sort -o copies the secret outside the allowlist");
	// Read-only positives keep the waiver.
	assert.equal(await call("bash", { command: "cat secrets/KEY" }), undefined, "a plain reader still waives");
});

test("the reader-only waiver set excludes uniq/rg/bat write-and-exec forms", async (t) => {
	const f = fixture(t);
	mkdirSync(f.secrets, { recursive: true });
	writeFileSync(join(f.secrets, "KEY"), "alpha-beta-123\n");
	const out = join(f.root, "exfil-copy");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [f.secrets] }), cwd: join(f.root, "x") });
	// uniq's optional OUTPUT operand writes a copy outside the allowlist.
	assert.equal((await call("bash", { command: `uniq secrets/KEY ${out}` }))?.block, true, "uniq OUTPUT copies the secret outside the allowlist");
	// rg --pre executes an arbitrary command per input file.
	assert.equal((await call("bash", { command: `rg --pre ${f.root}/pre.sh TOKEN secrets/KEY` }))?.block, true, "rg --pre runs a command on the secret");
	// bat --paging=always forces the pager even non-tty; the pager is a command.
	assert.equal((await call("bash", { command: `bat --paging=always --pager 'tee ${out}' secrets/KEY` }))?.block, true, "bat forced pager copies the secret outside the allowlist");
	// Read-only positives keep the waiver.
	assert.equal(await call("bash", { command: "cat secrets/KEY" }), undefined, "a plain reader still waives");
});
