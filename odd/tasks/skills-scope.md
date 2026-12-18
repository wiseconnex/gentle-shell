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

- T1 fork skills scope (branch feat/skills-scope): S1, S2, S9 — `lib/agents-config.ts`, `lib/agents-runner.ts`, `lib/agent-skills-scope.ts`, `extensions/child-context.ts`, tests, docs. Done: 7fe2444d0, merged 43606f22d.
- T2 fork cross-runtime fallback: S5 — `lib/external-attempt.ts` + `agents-runner.ts` fallBack branch for harness-kind steps. Done: 82bd5a068, merged 38a7d16d3.
- T3 extension `~/.pi/agent/extensions/external-subagent/`: S5 (Pi step dispatch: selector pi-candidates + pi-oneshot.ts) + S7 (backends.ts HerdrBackend terminal/desktop, callbacks/watcher). Done (user-owned dir; no commit). W2: pi-oneshot --thinking mapping.
- T4 agent config: S3, S4 — `skills:` lines in 9 Pi agent .md, created `frontend.md` + `cybersecurity.md`, `subagents.json` entries. Done. Frontmatter keys runtime/launcher/sandbox/timeout recognized in fork: 6368d4412 → 7c9d1865f.
- T5 chains + profiles: S6 — 23 roles rebuilt in `~/Documents/gentle-profiles/{profiles.json,profile-fallbacks.json}` (buckets + openrouter/nvidia tail), shown to user; profiles.json/models.json copies applied; Helium update (review-validator gemini-helium-high, research-scout gemini-helium-medium).
- T6 smoke + merge + relink: merge 38a7d16d3, guard allowlists merged (sensitive-path c1ff1cff5/76e2b9f18/c3443833b; config-write 9b98cb0ee), gentle-fork-sync ok, smoke agents + skills ok. Desktop canary pending (needs herdr desktop session).
- T7 guard allowlists: sensitive-path folder allowlist (S10) + config-write per-file allowlist for ~/.pi/gentle-ai/{profiles,models,profile-fallbacks}.json. Done, verified write to profiles.json.

## Log

- L1 (user): "Read the handoff at /home/wcnx/Documents/handoffs/2026-12-17-skills-scope-and-new-agents.md and start Phase A (planning and proposal) as it states."
- L2 (user): "en el caso de agy hay una excepcion los modelos hydrogen y Neon tienen una quota independiente a sonnet y opus asi que podrian formar parte de la misma cadena".
- L3 (user): "los fallbacks deben siempre ser de proveedores diferentes sean internos o externos".
- L4 (user): "necesitamos poder tener fallbacks entre runtimes diferentes... esa es la razon de ser del fork".
- L5 (user): frontend chain agy Neon → claude opus → openai-codex/gpt-6.2-sol; cybersecurity chain nan/glm5.4 → openai-codex/gpt-6.3-astra → agy Neon.
- L6 (user): "se puede agregar openrouter y nvidia como ultimos fallbacks, incluso con los mismos modelos...".
- L7 (user): herdr terminal TUI vs herdr desktop protocols must both work for calls/callbacks.
- L8 (user): "si" — Phase B go-ahead.
