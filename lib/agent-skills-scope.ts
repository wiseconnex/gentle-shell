// Per-agent scoping of Pi's skills catalog (S1/S2). The runner forwards either
// the packaged trio's no-catalog flag or an explicit `skills:` allowlist, and
// extensions/child-context.ts applies it to the loaded skills before the first
// prompt. Project skills are kept whatever the allowlist says.

/** The JSON allowlist a launching parent handed to this child; undefined means no allowlist was set. */
export function parseSkillsAllowlistEnv(value: string | undefined): ReadonlySet<string> | undefined {
	if (value === undefined || value.trim().length === 0) return undefined;
	try {
		const parsed: unknown = JSON.parse(value);
		if (!Array.isArray(parsed)) return undefined;
		return new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0));
	} catch {
		return undefined;
	}
}

function isPlainObject(entry: unknown): entry is Record<string, unknown> {
	return typeof entry === "object" && entry !== null && !Array.isArray(entry);
}

function skillName(entry: unknown): string {
	return isPlainObject(entry) && typeof entry.name === "string" ? entry.name : "";
}

function isProjectSkill(entry: unknown): boolean {
	return isPlainObject(entry) && (entry.sourceInfo as { scope?: unknown } | undefined)?.scope === "project";
}

/**
 * Filter `options.skills` in place: entries are removed with splice so the
 * array identity the runtime already holds is preserved (the same contract as
 * `hidePiSkillCatalog`). An entry whose `sourceInfo.scope` is `"project"` is
 * kept whatever the allowlist says (S2: project skills always survive); every
 * other entry needs its name on the allowlist. A malformed entry is dropped
 * without throwing, and a missing or malformed options object is untouched.
 */
export function scopePiSkillCatalog(options: { skills?: unknown } | null | undefined, allowlist: ReadonlySet<string>): void {
	if (!options || !Array.isArray(options.skills)) return;
	const skills = options.skills as unknown[];
	for (let index = skills.length - 1; index >= 0; index--) {
		const entry = skills[index];
		if (isProjectSkill(entry)) continue;
		if (allowlist.has(skillName(entry))) continue;
		skills.splice(index, 1);
	}
}
