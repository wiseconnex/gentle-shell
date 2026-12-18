# local-config — snapshot of user-owned configuration

This folder versions the pieces of our Gentle AI / Pi setup that live outside the fork
code: agent definitions, the user-owned extensions, our own skills, helper scripts and
the owner-controlled config files. It is a snapshot kept in git for traceability and for
restoring a machine; the live locations stay under `~/.pi/agent`, `~/.agents/skills`,
`~/.local/bin`, `~/.pi/gentle-ai` and `~/Documents/gentle-profiles`.

## Sync back to the live locations

```bash
local-config/sync.sh            # dry run: list what would be copied where
local-config/sync.sh --apply    # copy snapshot -> live locations
```

Restart Gentle Shell afterwards (extension modules and the primary skill catalog load at
process start; `skills-scope.json` and the child hook are re-read per prompt).

## What is NOT tracked (secrets)

- `~/.pi/agent/models.json` carries a literal provider apiKey -> never committed.
  Use `local-config/models.template.json` as the shape (nvidia uses the `!cat` reference).
- anything under `~/Projects/00-infra/secrets/` is only referenced by path, never copied.

## Contents

| folder | source |
| --- | --- |
| `agents/` | `~/.pi/agent/agents/*.md` (20 agent definitions) |
| `extensions/` | `~/.pi/agent/extensions/agents-check-hook.ts` + `external-subagent/` (user-owned extension: Pi-step dispatch, pi-oneshot, HerdrBackend terminal/desktop, selector, launchers, missions, watcher) |
| `skills/` | `~/.agents/skills/{skill-triage,agent-onboarding}/SKILL.md` (skills authored here) |
| `bin/` | `~/.local/bin/{skills-usage,agents-check}` |
| `pi-agent/` | `~/.pi/agent/{AGENTS.md,subagents.json,skills-scope.json}` |
| `gentle-profiles/` | `~/Documents/gentle-profiles/` copies (profiles, fallbacks, per-agent models, guard allowlists, triage log) |

Excluded on purpose: `external-subagent/.harness-models-union.json` (runtime cache),
`skills-usage-report.md` (generated), `profile-fallbacks.current.json` / `current-table.json` (stale copies), `models.json` of `~/.pi/agent` (secret).
