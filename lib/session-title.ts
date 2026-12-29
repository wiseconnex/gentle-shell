// Fork-local dynamic session titles (odd/tasks/session-title-dynamic.md T2, S1–S4).
//
// The session list shows `session.name ?? firstMessage`; this layer keeps the
// name at `<base> — <topic>` with an economical side-call after every settled
// turn (T3's extension wires pi's hooks). Everything here is pure logic plus
// one injected completion seam, and the whole check is silent by contract:
// any resolution, model, parse or timeout failure returns `skipped` and never
// throws, so the current name survives untouched. Message excerpts leave the
// session only through the shared redaction helper, never raw.
//
// Manual bases (S4): a /name the human set is respected as the base. It is
// distinguished from our own auto title by comparing the live name with the
// stored one; `manualBaseFromName` returns a name only when it differs from
// the last title we set ourselves.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Api, Context, Model, ProviderEnv, ProviderHeaders, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { completeSimple } from "@earendil-works/pi-ai/compat";
import { redactedLine } from "./agents-protocol.ts";

export const SESSION_TITLE_ENTRY = "gentle-shell.session-title";
export const SESSION_TITLE_COMMAND = "session-title";
/** Same economical model gentle-ai-explore runs on (resolved against the session registry). */
export const SESSION_TITLE_MODEL = "nan/deepseek-v4-flash";
export const SESSION_TITLE_TIMEOUT_MS = 8_000;
export const SESSION_TITLE_TOPIC_MAX = 60;
/** Bounded per-message excerpt handed to the cheap model, after redaction. */
export const SESSION_TITLE_EXCERPT_CHARS = 400;
export const SESSION_TITLE_MAX = 160;
const TITLE_TEXT_MAX = 200;
const LAST_TOPIC_MAX = 80;

export interface SessionTitleState {
	/** The last title this feature set itself; the anchor for manual-name detection. */
	autoTitle?: string;
	/** Base taken from a human-set /name; absent while titles use the project name. */
	manualBase?: string;
	/** The last topic the cheap model returned. */
	lastTopic?: string;
	/** Present only as false, after /session-title off. */
	enabled?: boolean;
}

/** One line of title text: control characters out, whitespace collapsed. */
export function cleanTitleText(text: unknown): string {
	if (typeof text !== "string") return "";
	return text.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ").replace(/\s+/g, " ").trim();
}

export function composeTitle(base: string, topic?: string): string {
	const name = cleanTitleText(base);
	const subject = cleanTitleText(topic);
	const title = subject.length > 0 ? `${name} — ${subject}` : name;
	if (title.length === 0) return title;
	return title.length > SESSION_TITLE_MAX ? `${title.slice(0, SESSION_TITLE_MAX - 1)}…` : title;
}

export function clipTopic(text: string): string {
	return text.length > SESSION_TITLE_TOPIC_MAX ? text.slice(0, SESSION_TITLE_TOPIC_MAX) : text;
}

/** The model's answer as a topic: first non-empty line, decoration off, ≤ 60 chars. */
export function extractTopic(text: string | undefined): string | undefined {
	if (typeof text !== "string") return undefined;
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "").replace(/\s+/g, " ").trim())
		.filter((line) => line.length > 0);
	const first = lines[0];
	if (first === undefined) return undefined;
	const stripped = first.replace(/^["'`*#\-\s]+/, "").replace(/["'`*]+$/, "").trim();
	return stripped.length > 0 ? clipTopic(stripped) : undefined;
}

export function parseModelSelection(selection: string): { provider: string; id: string } | undefined {
	const at = selection.indexOf("/");
	if (at <= 0 || at === selection.length - 1) return undefined;
	return { provider: selection.slice(0, at), id: selection.slice(at + 1) };
}

/** The project name: basename of the git toplevel when known, else of the cwd. */
export function projectName(cwd: string, gitTop?: string | undefined): string {
	const root = cleanTitleText(gitTop) || cleanTitleText(cwd);
	const name = root.split(/[\\/]/).filter((part) => part.length > 0).pop() ?? "";
	return name.length > 0 ? name : "session";
}

/** A live session name we did not set ourselves is the human's manual base. */
export function manualBaseFromName(currentName: string | undefined, autoTitle: string | undefined): string | undefined {
	const name = cleanTitleText(currentName);
	if (name.length === 0) return undefined;
	return name === cleanTitleText(autoTitle) ? undefined : name;
}

export function isSessionTitleEnabled(state: SessionTitleState): boolean {
	return state.enabled !== false;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && (part as { type?: string }).type === "text" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
		.filter((text) => text.length > 0)
		.join("\n");
}

/** The newest user and assistant message texts, redacted and bounded, for the topic prompt. */
export function lastMessageExcerpts(branch: readonly unknown[], maxChars: number = SESSION_TITLE_EXCERPT_CHARS): { user?: string; assistant?: string } {
	const out: { user?: string; assistant?: string } = {};
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index] as { type?: string; message?: { role?: string; content?: unknown } } | undefined;
		if (!entry || entry.type !== "message" || !entry.message || typeof entry.message.role !== "string") continue;
		const target = entry.message.role === "user" ? "user" : entry.message.role === "assistant" ? "assistant" : undefined;
		if (target === undefined || out[target] !== undefined) continue;
		const text = messageText(entry.message.content);
		if (text.length === 0) continue;
		out[target] = redactedLine(text, maxChars);
		if (out.user !== undefined && out.assistant !== undefined) break;
	}
	return out;
}

const SESSION_TITLE_SYSTEM_PROMPT = "You name coding sessions. Given the current session title and the latest messages, return ONLY the session's current topic: at most 60 characters, in the conversation's language, no quotes, no project name, no explanation. If the subject has not changed, return the current topic exactly as given.";

export function buildTitlePrompt(input: { base: string; currentTitle?: string; lastTopic?: string; userExcerpt?: string; assistantExcerpt?: string }): string {
	const title = cleanTitleText(input.currentTitle);
	const topic = cleanTitleText(input.lastTopic);
	const parts = [
		`Project: ${cleanTitleText(input.base)}`,
		`Current title: ${title.length > 0 ? title : "(none)"}`,
		`Current topic: ${topic.length > 0 ? topic : "(none)"}`,
	];
	if (typeof input.userExcerpt === "string" && input.userExcerpt.length > 0) parts.push(`Latest user message: ${input.userExcerpt}`);
	if (typeof input.assistantExcerpt === "string" && input.assistantExcerpt.length > 0) parts.push(`Latest assistant message: ${input.assistantExcerpt}`);
	return parts.join("\n");
}

function stateText(value: unknown, max: number): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

export function encodeSessionTitleState(state: SessionTitleState): Record<string, unknown> {
	const data: Record<string, unknown> = { schema: 1 };
	if (typeof state.autoTitle === "string" && state.autoTitle.length > 0) data.autoTitle = state.autoTitle;
	if (typeof state.manualBase === "string" && state.manualBase.length > 0) data.manualBase = state.manualBase;
	if (typeof state.lastTopic === "string" && state.lastTopic.length > 0) data.lastTopic = state.lastTopic;
	if (state.enabled === false) data.enabled = false;
	return data;
}

export function decodeSessionTitleState(value: unknown): SessionTitleState | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	if (raw.schema !== 1) return undefined;
	const state: SessionTitleState = {
		...(stateText(raw.autoTitle, TITLE_TEXT_MAX) === undefined ? {} : { autoTitle: stateText(raw.autoTitle, TITLE_TEXT_MAX) }),
		...(stateText(raw.manualBase, TITLE_TEXT_MAX) === undefined ? {} : { manualBase: stateText(raw.manualBase, TITLE_TEXT_MAX) }),
		...(stateText(raw.lastTopic, LAST_TOPIC_MAX) === undefined ? {} : { lastTopic: stateText(raw.lastTopic, LAST_TOPIC_MAX) }),
		...(raw.enabled === false ? { enabled: false as const } : {}),
	};
	return state;
}

/** Restore state on session start: the newest well-formed entry wins; a malformed newest record suppresses older knowledge. */
export function sessionTitleStateFromBranch(branch: readonly unknown[]): SessionTitleState {
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index] as { type?: string; customType?: string; data?: unknown } | undefined;
		if (!entry || entry.type !== "custom" || entry.customType !== SESSION_TITLE_ENTRY) continue;
		const decoded = decodeSessionTitleState(entry.data);
		return decoded ?? {};
	}
	return {};
}

/** The structural subset of pi's ModelRegistry this check needs (lib/inprocess-reviewer.ts pattern). */
export interface SessionTitleRegistry {
	find(provider: string, modelId: string): Model<Api> | undefined;
	getApiKeyAndHeaders(model: Model<Api>): Promise<
		| { readonly ok: true; readonly apiKey?: string; readonly headers?: ProviderHeaders; readonly baseUrl?: string; readonly env?: ProviderEnv }
		| { readonly ok: false; readonly error: string }
	>;
}

export interface SessionTitleCheckRequest {
	cwd: string;
	currentName?: string;
	state: SessionTitleState;
	userExcerpt?: string;
	assistantExcerpt?: string;
}

export interface SessionTitleCheckDeps {
	registry?: SessionTitleRegistry;
	complete: typeof completeSimple;
	modelSelection?: string;
	timeoutMs?: number;
	gitTop?: (cwd: string) => Promise<string | undefined>;
	now?: () => number;
}

export type SessionTitleCheckResult =
	| { kind: "applied"; title: string; topic: string; state: SessionTitleState }
	| { kind: "unchanged"; topic: string; state: SessionTitleState }
	| { kind: "skipped"; state: SessionTitleState };

function assistantText(message: { content?: unknown }): string {
	if (!message || !Array.isArray(message.content)) return "";
	return message.content
		.map((part) => (part && typeof part === "object" && (part as { type?: string }).type === "text" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
		.join("");
}

/** The default git-top read for the project base; any failure just means "use the cwd". */
export function defaultGitTop(cwd: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		try {
			execFile("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 2_000, windowsHide: true }, (error, stdout) => {
				resolve(error ? undefined : stdout.trim() || undefined);
			});
		} catch {
			resolve(undefined);
		}
	});
}

/**
 * One economical topic check (S2): resolve the cheap model against the session
 * registry, authenticate through the registry's own resolver, complete one
 * frozen prompt, and compose the new title. A skipped or unchanged result
 * leaves the current name alone; only `applied` carries a rename.
 */
export async function runSessionTitleCheck(request: SessionTitleCheckRequest, deps: SessionTitleCheckDeps): Promise<SessionTitleCheckResult> {
	const state: SessionTitleState = { ...request.state };
	try {
		const manual = manualBaseFromName(request.currentName, state.autoTitle);
		if (manual !== undefined && manual !== state.manualBase) state.manualBase = manual;
		// S4 (updated): a human-assigned name is final — no topic suffix and no
		// model call while it stands. A legacy composed title ("<manual> — topic")
		// is restored once to the stored manual base and then left alone.
		if (state.manualBase !== undefined) {
			const frozen = cleanTitleText(state.manualBase);
			if (frozen.length > 0) state.autoTitle = frozen;
			if (frozen.length > 0 && frozen !== cleanTitleText(request.currentName)) {
				return { kind: "applied", title: frozen, topic: state.lastTopic ?? "", state };
			}
			return { kind: "unchanged", topic: state.lastTopic ?? "", state };
		}
		const selection = parseModelSelection(deps.modelSelection ?? SESSION_TITLE_MODEL);
		const model = selection && deps.registry ? deps.registry.find(selection.provider, selection.id) : undefined;
		if (!model) return { kind: "skipped", state };
		const auth = await deps.registry!.getApiKeyAndHeaders(model);
		if (auth.ok === false) return { kind: "skipped", state };
		const base = projectName(request.cwd, deps.gitTop === undefined ? undefined : await deps.gitTop(request.cwd));
		const prompt = buildTitlePrompt({
			base,
			currentTitle: request.currentName,
			lastTopic: state.lastTopic,
			...(request.userExcerpt === undefined ? {} : { userExcerpt: request.userExcerpt }),
			...(request.assistantExcerpt === undefined ? {} : { assistantExcerpt: request.assistantExcerpt }),
		});
		const timeoutMs = deps.timeoutMs ?? SESSION_TITLE_TIMEOUT_MS;
		const now = deps.now ?? Date.now;
		const context: Context = {
			systemPrompt: SESSION_TITLE_SYSTEM_PROMPT,
			messages: [{ role: "user", content: prompt, timestamp: now() }],
		};
		const options: SimpleStreamOptions = {
			// A fresh id per completion keeps provider-side conversations isolated.
			sessionId: `session-title-${randomUUID()}`,
			signal: AbortSignal.timeout(timeoutMs),
			timeoutMs,
			maxRetries: 0,
			...(auth.apiKey === undefined ? {} : { apiKey: auth.apiKey }),
			...(auth.env === undefined ? {} : { env: auth.env }),
			...(auth.headers === undefined ? {} : { headers: auth.headers }),
		};
		// OAuth resolution may supply an account-specific endpoint: apply it to a
		// request-local copy, never the shared registry model (lib/inprocess-reviewer.ts).
		const requestModel = auth.baseUrl === undefined ? model : { ...model, baseUrl: auth.baseUrl };
		const assistant = await deps.complete(requestModel as never, context, options);
		const topic = extractTopic(assistantText(assistant));
		if (topic === undefined) return { kind: "unchanged", topic: state.lastTopic ?? "", state };
		const title = composeTitle(base, topic);
		if (title.length === 0 || title === cleanTitleText(request.currentName)) return { kind: "unchanged", topic, state };
		state.autoTitle = title;
		state.lastTopic = topic;
		return { kind: "applied", title, topic, state };
	} catch {
		// Silent by contract: a model, parse or timeout failure keeps the name.
		return { kind: "skipped", state };
	}
}
