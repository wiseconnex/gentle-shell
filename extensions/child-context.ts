import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { filterChildSessionContextFiles, type ContextFileOptions } from "../lib/child-context-files.ts";
import { CHILD_SKILLS_ALLOWLIST_ENV, CHILD_SKILLS_CATALOG_ENV } from "../lib/agents-runner.ts";
import { hidePiSkillCatalog } from "../lib/path-consent-fence.ts";
import { parseSkillsAllowlistEnv, parseSkillsScopeFile, scopePiSkillCatalog, skillsScopeFilePath } from "../lib/agent-skills-scope.ts";

// gentle-shell#1587: delegated children drop the orchestrator-only gentle-ai
// managed blocks and the engram-protocol memory block from their context files
// and keep everything else. Gentle Agents passes this file to every child with
// --extension because children do not load the gentle-pi package in the
// isolated Gentle Shell home. Outside a child session it only applies the
// orchestrator's skills-scope.json allowlist, if one is set.
export function createChildContextExtension(env: NodeJS.ProcessEnv = process.env): (pi: ExtensionAPI) => void {
	return (pi) => {
		pi.on("before_agent_start", (event) => {
			if (env.GENTLE_PI_AGENTS_CHILD !== "1") {
				// The orchestrator (primary session) can scope its own catalog
				// through <agent dir>/skills-scope.json (GENTLE_AGENT_SKILLS_SCOPE_FILE
				// overrides the path). The rule is the same as for children: project
				// skills always survive; named global/package skills survive; "none"
				// keeps only project skills. A missing, malformed, or keyless file
				// means no allowlist. The file is re-read on every call, so edits
				// apply without a restart, and nothing here ever throws.
				const scopeAllowlist = parseSkillsScopeFile(skillsScopeFilePath(env));
				if (scopeAllowlist) scopePiSkillCatalog(event?.systemPromptOptions, scopeAllowlist);
				return undefined;
			}
			// The filtered copies replace contextFiles on the same options object
			// (pi-claude-bridge rebuilds its prompt from it). This never throws,
			// keeps the original files on any error or malformed markers, and is
			// idempotent: already-filtered content has nothing left to remove. The
			// engram-protocol block goes too, because gentle-engram injects its own
			// memory protocol every turn; the file on disk keeps it.
			const options = (event as { systemPromptOptions?: ContextFileOptions | null } | undefined)?.systemPromptOptions;
			filterChildSessionContextFiles(options);
			// Scoping Pi's per-turn skills array in place (identity preserved) changes
			// what <available_skills> sends across launch forms, including package
			// skills from --extension that --no-skills alone leaves loaded. The source
			// skills remain for later turns. An explicit `skills:` allowlist keeps
			// project skills plus the named global/package ones; an empty allowlist
			// (`skills: none`) keeps only the project skills. The packaged trio's
			// no-catalog flag runs only without an allowlist and drops everything.
			const allowlist = parseSkillsAllowlistEnv(env[CHILD_SKILLS_ALLOWLIST_ENV]);
			if (allowlist) scopePiSkillCatalog(event?.systemPromptOptions, allowlist);
			else if (env[CHILD_SKILLS_CATALOG_ENV] === "1") hidePiSkillCatalog(event?.systemPromptOptions);
			return undefined;
		});
	};
}

export default function childContextExtension(pi: ExtensionAPI): void {
	createChildContextExtension()(pi);
}
