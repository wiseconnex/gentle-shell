// The one list of paths the sensitive-path policy denies. The tool guard
// (extensions/gentle-ai.ts) and the verifier preparer (scripts/prepare-verifier.mjs)
// both read it, so what the guard denies is never staged into verifier scratch.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";

// The list's env entry: it matches an env file (`.env.local`) and also a path
// under an `.env` directory (`.env/id_rsa`).
const ENV_PATH_PATTERN = /(^|\/)\.env(?:$|[./_-])/;
// The last path component is an env file name: `.env`, `.env.local`, not `.env/id_rsa`.
const ENV_FILE_NAME = /(^|\/)\.env(?:[._-][^/]*)?$/;

/** A path under an `.ssh` directory, or that directory itself. */
export const SSH_DIRECTORY_PATTERN = /(^|\/)\.ssh(?:\/|$)/;

export const SENSITIVE_PATH_PATTERNS: RegExp[] = [
	SSH_DIRECTORY_PATTERN,
	/(^|\/)\.credentials(?:\/|$)/,
	/(^|\/)library\/keychains(?:\/|$)/,
	/(^|\/)\.aws\/credentials$/,
	/(^|\/)\.config\/gh\/hosts\.ya?ml$/,
	/(^|\/)secrets(?:\/|$)/,
	ENV_PATH_PATTERN,
	/(^|\/)\.(?:envrc|netrc)(?:$|\/)/,
	/(^|\/)auth\.json$/,
	// LAN intercom (#3664): the linked peers' bearer tokens, the credentials this machine
	// issued, and the temporary files each is written through.
	/(^|\/)intercom-peers\.json(?:\.[^/]*\.tmp)?$/,
	/(^|\/)intercom\/devices\.json(?:\.[^/]*\.tmp)?$/,
	/\.(?:pem|key|p12|pfx)$/,
];

/** Matches a path already normalized to lowercase with forward slashes. */
export function matchesSensitivePathPattern(normalized: string): boolean {
	return SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * A path whose last component is an env file name and that no other pattern
 * denies: `.env.local`, not `.env.pem`, `~/.ssh/.env` or `.env/id_rsa`. Same input as matchesSensitivePathPattern.
 * The exclusion skips the env entry by identity: it must stay the one list entry named ENV_PATH_PATTERN.
 */
export function isEnvFilePath(normalized: string): boolean {
	return ENV_FILE_NAME.test(normalized) &&
		!SENSITIVE_PATH_PATTERNS.some((pattern) => pattern !== ENV_PATH_PATTERN && pattern.test(normalized));
}

/** A repository-relative path, normalized the way the guard normalizes it. */
export function isSensitiveRepositoryPath(path: string): boolean {
	return matchesSensitivePathPattern(path.trim().replace(/\\/g, "/").toLowerCase());
}

// ---------------------------------------------------------------------------
// The user's opt-in allowlist for the sensitive-path policy
// ---------------------------------------------------------------------------

// The tool guard can be told, per user, that certain directories hold no
// secret it must keep from the session: work under an allowlisted absolute
// directory bypasses the SENSITIVE_PATH_PATTERNS block only, never the
// desktop-folder guard, the ~/.pi/gentle-ai permission-config rules, the
// path-consent fence or the guarded-command confirmations. Every failure is
// empty: a missing, unreadable, malformed or wrongly shaped file allows
// nothing, so the deny list keeps its reach (fail closed).

export const SENSITIVE_PATH_ALLOWLIST_ENV = "GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE";
export const SENSITIVE_PATH_ALLOWLIST_FILE = "sensitive-path-allow.json";

/**
 * The spelling form the waiver's containment compare uses: on Windows paths
 * are case-folded and backslashes become separators; on POSIX the spelling is
 * kept exactly, because case-distinct directories name different places and a
 * backslash is an ordinary filename character, never a separator. The deny
 * list keeps its own case-insensitive matching; only the waiver compare and
 * the entries take this form.
 */
export function sensitivePathAllowlistSpelling(value: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? value.replace(/\\/g, "/").toLowerCase() : value;
}

/** Absolute by the platform's own spelling: a drive or UNC path on Windows, a leading `/` elsewhere. */
function isAbsoluteAllowlistSpelling(value: string, platform: NodeJS.Platform): boolean {
	if (platform === "win32") return /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(value);
	return value.startsWith("/");
}

/**
 * Normalized entry; undefined for anything that cannot name a real absolute
 * directory. Absoluteness is tested on the raw spelling before any
 * conversion: on POSIX a backslash is a filename character, so an entry
 * holding one is refused outright instead of being converted into a path it
 * never named (`\\home\\x` is not `/home/x`).
 */
function normalizeAllowlistEntry(value: unknown, platform: NodeJS.Platform): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0 || (platform !== "win32" && trimmed.includes("\\"))) return undefined;
	if (!isAbsoluteAllowlistSpelling(trimmed, platform)) return undefined;
	const directory = (platform === "win32" ? trimmed.replace(/\\/g, "/").toLowerCase() : trimmed).replace(/\/+$/, "");
	// `/` would allow everything, so it is not a directory entry.
	return directory.length === 0 || directory === "/" ? undefined : directory;
}

function readSensitivePathAllowlist(file: string, platform: NodeJS.Platform): string[] {
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
		const paths = (parsed as { paths?: unknown }).paths;
		if (!Array.isArray(paths)) return [];
		return [...new Set(paths.map((entry) => normalizeAllowlistEntry(entry, platform)).filter((entry): entry is string => entry !== undefined))];
	} catch {
		return [];
	}
}

/**
 * The allowlist entries, normalized. The path is the `GENTLE_AI_SENSITIVE_PATH_ALLOW_FILE`
 * override when it names an absolute file outside the session worktree (a
 * relative override would resolve against each reader's own cwd, and an
 * override inside the session cwd is model-writable, so both are ignored and
 * the list stays empty), else `<configHome>/sensitive-path-allow.json` when a
 * config home is given, else nothing to read. Every call re-reads the file:
 * it is tiny, and no memoized grant may outlive a file that has become
 * unreadable or malformed.
 */
export function loadSensitivePathAllowlist(env: NodeJS.ProcessEnv = process.env, configHome?: string, platform: NodeJS.Platform = process.platform, sessionCwd?: string): string[] {
	const override = env[SENSITIVE_PATH_ALLOWLIST_ENV];
	const overrideFile = typeof override === "string" ? override.trim() : "";
	const usingOverride = overrideFile.length > 0 && isAbsoluteAllowlistSpelling(overrideFile, platform);
	const file = usingOverride
		? overrideFile
		: overrideFile.length > 0 || configHome === undefined ? undefined : join(configHome, SENSITIVE_PATH_ALLOWLIST_FILE);
	if (file === undefined) return [];
	// A session-writable override lets the governed process grant itself the
	// waiver: inside the worktree it counts as no file at all. The placement is
	// judged natively on every platform: the override file's real location and
	// the session cwd's real location (the cwd itself may be a symlink) are
	// resolved with the OS realpath, walking up to the nearest existing
	// ancestor when a spelling does not exist yet. A cwd that cannot be
	// resolved is unreadable state: treat the override as inside and ignore it
	// (fail closed). The default config-home file is human-controlled (the
	// permission-config guard protects its directory) and is never filtered here:
	// a session whose cwd is the home directory would otherwise ignore it always.
	if (usingOverride && sessionCwd !== undefined) {
		if (nativeRealpathInside(file, sessionCwd, platform)) return [];
	}
	return readSensitivePathAllowlist(file, platform);
}

/**
 * True when the file's real location (or the real location of its nearest
 * existing ancestor, joined with the absent tail) sits inside the native
 * resolution of the directory. Unresolvable state fails closed (true: treat
 * as inside, ignore the file).
 */
function nativeRealpathInside(file: string, directory: string, platform: NodeJS.Platform): boolean {
	const spelling = (path: string): string => platform === "win32" ? path.replace(/\\/g, "/").toLowerCase() : path;
	const inside = (candidate: string, dir: string): boolean => {
		const normalized = spelling(candidate);
		const resolvedDir = spelling(dir.replace(/\/+$/, ""));
		return normalized === resolvedDir || normalized.startsWith(`${resolvedDir}/`);
	};
	// The directory itself resolved natively; an unresolvable cwd is unreadable
	// state, so the file counts as inside (fail closed).
	const resolveDirectory = (): string | undefined => {
		try {
			return realpathSync.native(directory);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
			try {
				lstatSync(directory);
				return undefined;
			} catch (lstatError) {
				const lstatCode = (lstatError as NodeJS.ErrnoException).code;
				return lstatCode === "ENOENT" || lstatCode === "ENOTDIR" ? undefined : undefined;
			}
		}
	};
	const resolvedDirectory = resolveDirectory();
	if (resolvedDirectory === undefined) return true;
	const tail: string[] = [];
	let current = file;
	for (;;) {
		let real: string;
		try {
			real = realpathSync.native(current);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") return true;
			try {
				realpathSync.native(posix.dirname(current));
				// The parent exists, so the file's own absence is enough to judge:
				// a missing file in a resolvable place is still placed by it.
				return inside(posix.normalize(posix.join(realpathSync.native(posix.dirname(current)), tail.join("/"))), resolvedDirectory);
			} catch {
				/* The parent does not resolve either; walk further up. */
			}
			const parent = posix.dirname(current);
			if (parent === current) return true;
			tail.unshift(posix.basename(current));
			current = parent;
			continue;
		}
		const candidate = tail.length === 0 ? real : posix.normalize(posix.join(real, tail.join("/")));
		return inside(candidate, resolvedDirectory);
	}
}

/** True when the path, in the same spelling form as the entries (sensitivePathAllowlistSpelling), is an entry or directly inside one. */
export function isSensitivePathAllowlisted(normalizedAbsolutePath: string, allowlist: readonly string[]): boolean {
	return allowlist.some((entry) => normalizedAbsolutePath === entry || normalizedAbsolutePath.startsWith(`${entry}/`));
}
