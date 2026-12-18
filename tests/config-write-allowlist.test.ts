import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_WRITE_ALLOWLIST_ENV, CONFIG_WRITE_ALLOWLIST_FILE, isConfigWriteAllowed, loadConfigWriteAllowlist } from "../lib/config-write-allowlist.ts";

// gentle-shell config-write allowlist: the owner's optional list of exact
// config files model write/edit tools may touch under the Gentle config home.
// A missing, unreadable, malformed or wrongly shaped file is an empty list:
// it fails closed, and every call re-reads it.

function fixture(t: test.TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "config-write-allow-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "config");
	mkdirSync(home, { recursive: true });
	let allowEnv: string | undefined;
	t.after(() => { if (allowEnv !== undefined) delete process.env[CONFIG_WRITE_ALLOWLIST_ENV]; });
	return {
		root,
		home,
		writeAllowlist(content: unknown, name = CONFIG_WRITE_ALLOWLIST_FILE) {
			const file = join(home, name);
			writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content)}\n`);
			return file;
		},
		useEnvOverride(file: string | undefined) {
			if (file === undefined) delete process.env[CONFIG_WRITE_ALLOWLIST_ENV];
			else process.env[CONFIG_WRITE_ALLOWLIST_ENV] = file;
			allowEnv = file;
		},
	};
}

test("the default file is <configHome>/config-write-allow.json and entries are exact absolute files", (t) => {
	const f = fixture(t);
	f.writeAllowlist({ paths: [join(f.home, "models.json"), "  "] });
	assert.deepEqual(loadConfigWriteAllowlist(process.env, f.home), [join(f.home, "models.json")]);
	// Relative, backslash, root, trailing-slash and dot-basename entries are not files the list can permit.
	f.writeAllowlist({ paths: ["models.json", `${join(f.home, "x")}.json\\`, "/", `${join(f.home, "dir")}/`, `${join(f.home, "dir")}/.`, `${join(f.home, "dir")}/..`, 7, null] });
	assert.deepEqual(loadConfigWriteAllowlist(process.env, f.home), []);
	f.writeAllowlist({ paths: [`${join(f.home, "a.json")}`, `${join(f.home, "a.json")}`] });
	assert.deepEqual(loadConfigWriteAllowlist(process.env, f.home), [`${join(f.home, "a.json")}`], "duplicate entries collapse");
});

test("an absolute env override replaces the default file; a relative override grants nothing", (t) => {
	const f = fixture(t);
	const override = join(f.root, "override.json");
	f.writeAllowlist({ paths: [join(f.home, "models.json")] });
	assert.deepEqual(loadConfigWriteAllowlist(process.env, f.home), [join(f.home, "models.json")], "default file is read without an override");
	writeFileSync(override, `${JSON.stringify({ paths: [join(f.home, "channel.json")] })}\n`);
	f.useEnvOverride(override);
	assert.deepEqual(loadConfigWriteAllowlist(process.env, f.home), [join(f.home, "channel.json")]);
	f.useEnvOverride("relative-allow.json");
	assert.deepEqual(loadConfigWriteAllowlist(process.env, f.home), [], "a relative override resolves against each reader's cwd and fails closed");
	f.useEnvOverride(undefined);
	assert.deepEqual(loadConfigWriteAllowlist(process.env, f.home), [join(f.home, "models.json")], "removing the override restores the default file");
});

test("missing, malformed and wrongly shaped files are an empty list", (t) => {
	const f = fixture(t);
	assert.deepEqual(loadConfigWriteAllowlist(process.env, f.home), [], "missing file");
	for (const content of ["", "{", "[]", '"x"', "null", "{}", '{"paths":{}}', '{"paths":"x"}', '{"paths":[7]}', '{"other":[]}']) {
		f.writeAllowlist(content);
		assert.deepEqual(loadConfigWriteAllowlist(process.env, f.home), [], JSON.stringify(content));
	}
});

test("waiver requires exact lexical AND native realpath identity, file only", (t) => {
	const f = fixture(t);
	const listed = join(f.home, "models.json");
	const link = join(f.home, "link.json");
	writeFileSync(listed, "{}\n");
	symlinkSync(listed, link);
	const allowlist = [listed];
	// The listed file itself, and only it.
	assert.equal(isConfigWriteAllowed(listed, allowlist), true);
	assert.equal(isConfigWriteAllowed(join(f.home, "sibling.json"), allowlist), false, "no prefix or sibling matching");
	assert.equal(isConfigWriteAllowed(join(f.home, "nested", "models.json"), allowlist), false);
	assert.equal(isConfigWriteAllowed(f.home, allowlist), false, "the directory itself is not a listed file");
	// A symlink spelling whose realpath is the listed file: the lexical leg fails, so it is not waived.
	assert.equal(isConfigWriteAllowed(link, allowlist), false, "lexical and realpath must both match an entry");
	// An entry naming the link only: the realpath leg fails for the link spelling.
	assert.equal(isConfigWriteAllowed(link, [link]), false);
	assert.equal(isConfigWriteAllowed(listed, [link]), false);
	assert.equal(isConfigWriteAllowed(listed, []), false, "an empty list allows nothing");
	assert.equal(isConfigWriteAllowed(join(f.home, "missing.json"), [join(f.home, "missing.json")]), true, "an absent leaf keeps its lexical identity");
});
