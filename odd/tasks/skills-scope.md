# Skills scope + new agents + cross-runtime fallbacks

Feature: per-agent global skill scoping, two new agents, cross-runtime fallback chains with provider-bucket policy. Proposal: `/home/wcnx/Documents/handoffs/2026-12-17-skills-scope-proposal.md`.

## Specs

- S1: Agent `.md` frontmatter accepts `skills:` — absent = today's full catalog; `skills: none` = only project skills; `skills: a, b` = project skills + named global/package skills. Filter in the child context hook via `Skill.sourceInfo.scope` (`project` kept always; others kept only when allowlisted by name). Backward compatible; attribution rule for the packaged trio (`gentle-ai-worker/explore/verify` keep today's no-catalog rule when `skills:` absent) — user: "si ese trio empaquetado es la version original de gentle-ai, lo dejamos asi por ahora".
- S2: "project skills must keep working (skills created inside a project's .agents/skills/ or .pi/skills/ must stay available to agents automatically, independent of the per-agent scoping of GLOBAL skills)".
- S3: Assignment matrix applied to all 21 roles (proposal §2.2), 3–12 skills per role.
- S4: New agents: `frontend` (external agy: `agy/gemini-4-neon-high` → `claude/opus` → `openai-codex/gpt-6.2-sol`) and `cybersecurity` (Pi read-only: `nan/glm5.4` → `openai-codex/gpt-6.3-astra` → `agy/gemini-4-neon-high`).
- S5: "necesitamos poder tener fallbacks entre runtimes diferentes": chains may mix Pi provider models and external harness models in both directions; the next runtime re-runs the task from the start ("re-ejecución desde el inicio").
- S6: Provider buckets: every step from a different provider/quota bucket (pairwise distinct), agy splits into agy-gemini (hydrogen/neon/carbon) and agy-claude (opus/sonnet 5-5); "se puede agregar openrouter y nvidia como ultimos fallbacks, incluso con los mismos modelos ya que ambos tienen limites mas estrechos de cuotas o de disponibilidad de proveedores".
- S7: "debemos hacer que los llamados y callbacks sean compatibles con ambos dependiendo si usamos gentle shell desde el herdr desktop o desde el herdr TUI" — herdr terminal TUI (herdr CLI, HERDR_PANE_ID) vs herdr desktop (`herdr-app do`, `hc`, HC_TERMINAL_ID, OSC 7501) backends.
- S8: No changes to `~/.hermes`, `~/.claude/skills` originals; no pushes/publishing.
- S9: Fork tests + typecheck pass; docs updated; profiles copies in `~/Documents/gentle-profiles/` with cp commands for the user.

## Tasks

- T1 fork skills scope (branch feat/skills-scope): S1, S2, S9 — `lib/agents-config.ts`, `lib/agents-runner.ts`, `lib/path-consent-fence.ts` (or new helper), `extensions/child-context.ts`, tests, docs. Commit: pending.
- T2 fork cross-runtime fallback: S5 — fork new headless external attempt module + `agents-runner.ts` fallBack branch for harness-kind steps; commit pending.
- T3 extension `~/.pi/agent/extensions/external-subagent/`: S5 (Pi step dispatch from external oneshot) + S7 (HerdrBackend terminal/desktop, callbacks/watcher); commit pending.
- T4 agent config: S3, S4 — `skills:` lines in `~/.pi/agent/agents/*.md`, create `frontend.md` + `cybersecurity.md`, `~/.pi/agent/subagents.json` (`runtime.frontend`, `model_profiles.frontend`, `model_profiles.cybersecurity`). Commit pending.
- T5 chains + profiles: S6 — rebuild 20 chains in `~/Documents/gentle-profiles/profile-fallbacks.json`, add `frontend`/`cybersecurity` rows to `profiles.json`; cp commands. Commit pending.
- T6 smoke + merge + relink: S9 — merge branches into `local/integration`, `gentle-fork-sync`, smoke, restart notice. Commit pending.

## Log

- L1 (user): "Read the handoff at /home/wcnx/Documents/handoffs/2026-12-17-skills-scope-and-new-agents.md and start Phase A (planning and proposal) as it states."
- L2 (user): "en el caso de agy hay una excepcion los modelos hydrogen y Neon tienen una quota independiente a sonnet y opus asi que podrian formar parte de la misma cadena".
- L3 (user): "los fallbacks deben siempre ser de proveedores diferentes sean internos o externos".
- L4 (user): "necesitamos poder tener fallbacks entre runtimes diferentes... esa es la razon de ser del fork".
- L5 (user): frontend chain agy Neon → claude opus → openai-codex/gpt-6.2-sol; cybersecurity chain nan/glm5.4 → openai-codex/gpt-6.3-astra → agy Neon.
- L6 (user): "se puede agregar openrouter y nvidia como ultimos fallbacks, incluso con los mismos modelos...".
- L7 (user): herdr terminal TUI vs herdr desktop protocols must both work for calls/callbacks.
- L8 (user): "si" — Phase B go-ahead.
