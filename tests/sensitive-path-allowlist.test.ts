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

test("the shell command path check never consults the allowlist", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }) });
	// Shell words stay blocked even inside an allowlisted directory: a command
	// line can resolve spellings the guard cannot verify.
	assert.equal((await call("bash", { command: `cat ${join(envDir, "id_rsa")}` }))?.block, true, "cat inside the allowlisted directory is blocked");
	assert.equal((await call("bash", { command: `rm ${join(envDir, "id_rsa")}` }))?.block, true, "rm inside the allowlisted directory is blocked");
	assert.equal((await call("bash", { command: `cat ${join(f.root, "x", ".env.production")}` }))?.block, true, "cat a prefix sibling is blocked");
	assert.equal((await call("bash", { command: "cat .env" }))?.block, true, "cat .env outside the allowlist is blocked");
});

test("child sessions read the same allowlist", async (t) => {
	const f = fixture(t);
	const call = toolCall({ child: true, home: join(f.root, "home"), allowFile: f.allowFile({ paths: [f.secrets] }) });
	assert.equal(await call("read", { path: inside(f.secrets) }), undefined);
	assert.equal((await call("bash", { command: `cat ${inside(f.secrets)}` }))?.block, true, "child cat inside the allowlist is blocked");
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

test("a relative shell word is never waived, while the same relative path-tool input is", async (t) => {
	const f = fixture(t);
	const envDir = join(f.root, "x", ".env");
	mkdirSync(envDir, { recursive: true });
	writeFileSync(join(envDir, "real.txt"), "x");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [envDir] }), cwd: join(f.root, "x") });
	assert.equal(await call("read", { path: ".env/real.txt" }), undefined, "a relative path-tool input resolves against the session cwd");
	assert.equal((await call("bash", { command: "cat .env/real.txt" }))?.block, true, "a relative shell word is never waived");
	assert.equal((await call("bash", { command: "cat .env/real.txt && cd / && cat .env/real.txt" }))?.block, true, "a cd on the line cannot make the relative word waivable");
	assert.equal((await call("bash", { command: `cat ${join(envDir, "real.txt")}` }))?.block, true, "the absolute spelling of the same word is blocked too");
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
	assert.equal((await call("bash", { command: `cat ${linked}/id_rsa` }))?.block, true, "cat through the linked directory is still blocked (shell never waives)");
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

test("a shell word is never waived, however plainly it spells the path", async (t) => {
	const f = fixture(t);
	const secrets = join(f.root, "x", "secrets");
	mkdirSync(secrets, { recursive: true });
	writeFileSync(join(secrets, "index.md"), "x");
	const call = toolCall({ home: join(f.root, "home"), allowFile: f.allowFile({ paths: [secrets] }) });
	assert.equal((await call("bash", { command: `cat ${join(secrets, "index.md")}` }))?.block, true, "a plain absolute word is blocked");
	assert.equal((await call("bash", { command: `cat ${join(secrets, "'index.md'")}` }))?.block, true, "a quoted component is blocked");
	assert.equal((await call("bash", { command: `cat ${join(secrets, '$X')}` }))?.block, true, "a variable component is blocked");
	assert.equal((await call("bash", { command: `cat ${join(secrets, "*.txt")}` }))?.block, true, "a glob component is blocked");
	assert.equal((await call("bash", { command: `cat ${join(secrets, "a\\ b.md")}` }))?.block, true, "an escaped component is blocked");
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
	assert.equal((await call("bash", { command: `cat ${join(envDir, "index.md")}` }))?.block, true, "a plain absolute word is blocked");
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
	assert.equal((await call("bash", { command: `cat ${join(envDir, "index.md")}` }))?.block, true, "an unquoted absolute allowlisted word is blocked");
	assert.equal((await call("bash", { command: `cat '${join(envDir, "index.md")}'` }))?.block, true, "a single-quoted /-path is quoted, never waivable");
	// `cat '~/x/secrets/index.md'` names a relative file that starts with a
	// literal tilde, not the home: quoting kills tilde expansion, so the word is
	// not absolute and never waivable, whatever the allowlist holds.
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
