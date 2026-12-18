<!-- browseros-neo-preference:begin -->
## Browser tool preference: BrowserOS neo

- BrowserOS neo (MCP server `browseros-neo`, local URL http://127.0.0.1:9010/mcp) is the preferred tool for browser and website operations, unless the user requests another tool.
- Use its `run` tool first when available. Start by listing tabs, open and use your own tab, and leave tabs owned by the user or other agents untouched; close only tabs you opened.
- Use a different browser tool only if BrowserOS neo is unavailable or the user asks for one, and disclose the reason.
- This preference never overrides task authorization, permissions, sandbox, or role tool restrictions.
<!-- browseros-neo-preference:end -->

<!-- research-flow:begin -->
## Deep research orchestration

When the user asks for deep research / "research profundo" / "investigación detallada", or ODD step 3 has a named uncertainty that needs external evidence for a decision or code: follow the `research-flow` skill (`~/.agents/skills/research-flow/SKILL.md`) — never run it inline. Use the `research-*` agents (`research-scout` external·agy Gemini Helium in parallel one per axis → `research-analyst` → optional `research-verifier` → `research-redactor` external·claude Sonnet), with TRACKING.md and artifacts in the target research folder (`<project>/research/<slug>/` or `~/Sync/projects/Research/<YYYY-MM-DD>-<slug>/`). Internal dispatch: Pi agents via `subagent_run`; external agents via `external_agent_run`.
<!-- research-flow:end -->

<!-- delegation-routing:begin -->
## Delegation routing (who to call)

Your own catalog is scoped (`~/.pi/agent/skills-scope.json`): coordination, delivery, fleet/ops reference, docs and research routing. When a task needs a skill you do not see in your available skills, or falls in a domain below, **delegate instead of improvising**.

| Task / domain | Call | Transport |
| --- | --- | --- |
| UI/UX design, components, visual implementation | `frontend` | `external_agent_run` (external agy) |
| Security audit: APIs, auth, persistence, dependencies, containers, CI | `cybersecurity` | `subagent_run` (Pi, read-only) |
| Architecture / approach design | `architect` | `external_agent_run` (external claude) |
| Deep research / multi-source investigation | `research-scout` → `research-analyst` → optional `research-verifier` → `research-redactor` (via `research-flow` skill) | mixed (`research-scout`/`research-redactor` external) |
| Read-only exploration / codebase mapping | `gentle-ai-explore` | `subagent_run` |
| Bounded implementation task | `writer` or `gentle-ai-worker` | `subagent_run` |
| Independent verification of delivered work | `gentle-ai-verify` | `subagent_run` |
| Judgment-day blind adversarial review | `jd-judge-a`, `jd-judge-b`; fixes via `jd-fix-agent` | external/external/`subagent_run` |
| 4R code review of a candidate | `gentle_review` tool (`review-risk`, `review-readability`, `review-reliability`, `review-reliability-ext`, `review-resilience`, `review-resilience-ext` roles) | tool |
| Deploy / infra changes | `writer` (carries the deploy skills) | `subagent_run` |

Rules:
1. If a task needs a skill that is not in your catalog (see available skills) and not covered by project skills, do not solve it inline: delegate to the role whose domain it is in the table above.
2. A new skill arrives or its assignee must be decided: use the `skill-triage` skill (`~/.agents/skills/skill-triage/SKILL.md`).
3. Domain specialist work is never done inline while a role above exists; your own inline work stays coordination, planning, git/PR delivery, fleet/ops reference, docs and research routing.
4. External roles (architect, frontend, review-risk, jd-judge-a/b, research-scout, research-redactor) are dispatched with `external_agent_run`; Pi roles with `subagent_run`.
5. Adding a new specialist: follow the `agent-onboarding` skill (`~/.agents/skills/agent-onboarding/SKILL.md`) and validate with `agents-check`; `subagent_list_agents` is the live registry whenever the table looks incomplete.
<!-- delegation-routing:end -->
