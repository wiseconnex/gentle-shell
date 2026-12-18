// The owner's optional per-file allowlist for model write/edit tools under the
// Gentle config home (lib/auto-permission-runtime.ts's protectedMutation).
// The tool guard reads it on every call: it is tiny, and no memoized grant may
// outlive a file that has become unreadable or malformed. Every failure is
// empty: a missing, unreadable, malformed or wrongly shaped file allows
// nothing, so the permission-config guard keeps its reach (fail closed).
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { gentlePiConfigHome } from "./agent-home.ts";

export const CONFIG_WRITE_ALLOWLIST_ENV = "GENTLE_AI_CONFIG_WRITE_ALLOW_FILE";
export const CONFIG_WRITE_ALLOWLIST_FILE = "config-write-allow.json";

/** Absolute by the platform's own spelling: a drive or UNC path on Windows, a leading `/` elsewhere. */
function isAbsoluteSpelling(value: string, platform: NodeJS.Platform): boolean {
	if (platform === "win32") return /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(value);
	return value.startsWith("/");
}

/** The compare form the allowlist uses: case-folded with unified separators on Windows; POSIX keeps the spelling exactly. */
function spelling(path: string, platform: NodeJS.Platform): string {
	return platform === "win32" ? path.replace(/\\/g, "/").toLowerCase() : path;
}

/**
 * Normalized entry; undefined for anything that does not name an absolute
 * file. Absoluteness is tested on the raw spelling before any conversion: on
 * POSIX a backslash is a filename character, so an entry holding one is
 * refused outright instead of being converted into a path it never named.
 * A trailing slash, an empty or dot basename, or `/` itself names a
 * directory, and directories are never allowlist entries.
 */
function normalizeEntry(value: unknown, platform: NodeJS.Platform): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0 || (platform !== "win32" && trimmed.includes("\\"))) return undefined;
	if (!isAbsoluteSpelling(trimmed, platform)) return undefined;
	const normalized = spelling(trimmed, platform);
	if (normalized.endsWith("/")) return undefined;
	const base = normalized.slice(normalized.lastIndexOf("/") + 1);
	if (base.length === 0 || base === "." || base === "..") return undefined;
	return normalized;
}

/**
 * The allowlist entries, normalized. The path is the `GENTLE_AI_CONFIG_WRITE_ALLOW_FILE`
 * override when it names an absolute file (a relative override would resolve
 * against each reader's own cwd, so it grants nothing: the list stays empty),
 * else `<gentlePiConfigHome(env)>/config-write-allow.json`. Every call
 * re-reads the file: no memoized grant may outlive the file it came from.
 */
export function loadConfigWriteAllowlist(env: NodeJS.ProcessEnv = process.env, configHome?: string, platform: NodeJS.Platform = process.platform): string[] {
	const override = env[CONFIG_WRITE_ALLOWLIST_ENV];
	const overrideFile = typeof override === "string" ? override.trim() : "";
	if (overrideFile.length > 0 && !isAbsoluteSpelling(overrideFile, platform)) return [];
	const file = overrideFile.length > 0 ? overrideFile : join(configHome ?? gentlePiConfigHome(env), CONFIG_WRITE_ALLOWLIST_FILE);
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
		const paths = (parsed as { paths?: unknown }).paths;
		if (!Array.isArray(paths)) return [];
		return [...new Set(paths.map((entry) => normalizeEntry(entry, platform)).filter((entry): entry is string => entry !== undefined))];
	} catch {
		return [];
	}
}

/**
 * True only for an exact canonical file the owner listed: the candidate's
 * lexical normalized absolute path AND its native realpath (`realpathSync.native`,
 * when the path exists) must each equal an allowlist entry. No directory
 * prefix matching: an entry permits that one file alone, never its siblings,
 * its children or its directory.
 */
export function isConfigWriteAllowed(candidate: string, allowlist: readonly string[], platform: NodeJS.Platform = process.platform): boolean {
	if (allowlist.length === 0) return false;
	const lexical = spelling(resolve(candidate), platform);
	if (!allowlist.includes(lexical)) return false;
	try {
		return allowlist.includes(spelling(realpathSync.native(candidate), platform));
	} catch {
		// No native location (an absent leaf): the lexical identity is all that exists.
		return true;
	}
}
