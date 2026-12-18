---
scope: global
name: agent-onboarding
description: Step-by-step checklist to add (or validate) a specialist agent to this machine's Gentle AI fleet — agent .md frontmatter, subagents.json, profiles/profile-fallbacks mirrors, skills assignment, AGENTS.md routing, and agents-check validation.
---

# Agent onboarding (Gentle AI fleet)

Follow every step in order. Read the live files before editing — never work from
memory. After step 7 the fleet must pass `agents-check` with zero FAILs.

## 1. Create the agent definition — `~/.pi/agent/agents/<name>.md`

Frontmatter is required and parsed strictly: `name`, `description`, `model`,
`thinking` are mandatory for every agent.

**Pi runtime** (dispatched via `subagent_run`): needs a `tools` list and, for
skill scoping, a `skills:` csv line (project skills always auto-appear;
`skills: none` = project only):

```yaml
---
name: cybersecurity
description: Cybersecurity auditor — evidenced security findings on code, APIs, auth, persistence, dependencies, containers and CI. Read-only.
model: nan/glm5.4
thinking: high
tools:
  - "*": false
  - read
  - grep
  - find
  - bash
  - codemode
  - mcp
skills: qa-cybersecurity, conducting-api-security-testing, testing-for-xss-vulnerabilities
---
```

**External runtime** (dispatched via `external_agent_run`; agy or claude CLI):
adds `runtime`, `launcher`, `sandbox`, `timeout` — no `tools`, no Pi `skills:`
line (external agents never read the Pi catalog). Example — see the existing
`~/.pi/agent/agents/research-scout.md` frontmatter:
`model: gemini-helium-medium`, `thinking: medium`, `runtime: external`,
`launcher: agy`, `sandbox: workspace-direct`, `timeout: 1800`.

## 2. Register in `~/.pi/agent/subagents.json`

- `runtime.<name> = { "kind": "external", "launcher": "agy" | "claude" }` — ONLY
  for external agents. Never add a runtime entry for a Pi agent.
- `model_profiles.<name> = { "model": <same as .md>, "effort": <thinking> }` —
  for EVERY agent (Pi and external).

## 3. Profiles — model + thinking rows

- Add a `{ "model": ..., "thinking": ... }` row for the agent under
  `profiles.current` in `~/.pi/gentle-ai/profiles.json`.
- Mirror the same change in `~/Documents/gentle-profiles/profiles.json` (the
  live file `~/.pi/gentle-ai/profiles.json` is writable directly; the Documents
  copy is the durable mirror — keep both in sync).
- If `~/.pi/gentle-ai/models.json` carries per-agent model rows, mirror the new
  row there (and in `~/Documents/gentle-profiles/models.json`) too.

## 4. Fallback chain — `~/.pi/gentle-ai/profile-fallbacks.json`

Add `profiles.current.<name> = [ {model, thinking}, ... ]` and mirror it in
`~/Documents/gentle-profiles/profile-fallbacks.json`.

**Bucket policy (user-approved, enforced by `agents-check`):** every step in a
chain (primary included) must come from a pairwise-distinct quota bucket.

- Pi buckets: `nan`, `openai-codex`, `openrouter`, `nvidia` (prefix before `/`).
- External `claude` harness (opus/sonnet/haiku ids) is one bucket: `claude`.
- External `agy` splits into TWO independent buckets: `agy-gemini`
  (gemini-helium/neon/carbon/hydrogen ids) and `agy-claude`
  (claude-opus-5-5-*/claude-sonnet-5-5-* ids). One of each may coexist.
- `openrouter` and `nvidia` steps are allowed ONLY as the tail (last) steps and
  may repeat a model already in the chain; never place them mid-chain.

Validate the model ids exist before saving:

- Pi: `pi --list-models` (grep `^<provider>` — e.g. `nan/deepseek-v4-pro`).
- agy: `agy models` (ids like `gemini-helium-high`, `gemini-4-neon-high`,
  `claude-opus-5-5-high`).
- claude harness ids: `opus`, `sonnet`, `haiku`.

Example legal chain (frontend): primary `agy/gemini-4-neon-high` (agy-gemini) →
`claude/opus` (claude) → `openai-codex/gpt-6.2-sol` (openai-codex) → tail
`openrouter/...:free`, `nvidia/...` repeats allowed.

## 5. Assign skills

- Pi runtime: append names to the `skills:` csv in the agent `.md`. Run the
  `skill-triage` skill for the decision (cluster classification, role/domain
  map, triage-log row) — never assign ad hoc.
- External runtime: add a `## Skills available in this fleet` section with
  bullets carrying REAL SKILL.md paths. Directory names often differ from the
  frontmatter `name:` — find them with
  `grep -rl '^name: <skill>' ~/.agents/skills/*/SKILL.md`.

## 6. Delegation routing — `~/.pi/agent/AGENTS.md`

Add or patch the row in the `delegation-routing` table (task/domain → call →
transport), plus rule 4's external/Pi classification if needed.
`agents-check` fails when any `agents/*.md` name is missing from that block.

## 7. Verify

1. `agents-check` — must exit 0 (FAILs block; WARNs need a look).
2. `subagent_list_agents` — live registry; it should match the AGENTS.md table.
3. Smoke test: dispatch a trivial task via `subagent_run` (Pi) or
   `external_agent_run` (external) and confirm the reply.

**Restart notes:** a restart is needed ONLY for fork code changes — agent
`.md` files, `subagents.json`, and `profile-fallbacks.json` are re-read per
launch; `profiles.json` needs a restart or `GENTLE_PI_PROFILE_FOLLOW=1`.
