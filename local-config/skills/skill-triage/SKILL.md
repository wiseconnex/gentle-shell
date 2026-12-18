---
name: skill-triage
description: Triage a newly arrived skill (or an on-demand review) — classify it into thematic clusters, decide which role(s) should have it, apply the assignment to the agent .md files / skills-scope.json, and record the decision in the triage log. Use when a new skill appears in ~/.agents/skills, ~/.pi/agent/skills, or a project's .agents/skills, or when the user asks to review or assign a skill.
---

# Skill triage

When a new skill appears (in `~/.agents/skills`, `~/.pi/agent/skills`, or a project's
`.agents/skills`) or when an assignment review is requested on demand:

## 1. Read and classify

1. Read the skill's `SKILL.md` — note its name, description, and body.
2. Classify it into exactly one thematic cluster:
   `ui-design-frontend`, `security-cyber`, `devops-infra-docker-deploy`,
   `research-verification`, `testing-review-debug`, `git-github-gitlab`,
   `hermes-fleet-agents`, `omarchy-desktop`, `media-image-video-audio`,
   `marketing-content-copy`, `data-db-ollama`, `docs-markdown-pdf`,
   `workflow-productivity`, `other`.

## 2. Read current assignments (live sources, never from memory)

- Pi agents — `~/.pi/agent/agents/*.md`, frontmatter `skills:` csv line.
- External agents — same `.md` files, the `## Skills available in this fleet`
  section (bulleted `/home/wcnx/.agents/skills/<name>/SKILL.md` paths).
- Orchestrator — `~/.pi/agent/skills-scope.json`, key `orchestrator`.

Role → domain map (assignments live inside these domains only):

| Roles | Domain |
| --- | --- |
| orchestrator | coordination / git / fleet / docs / research routing only (~24 skills cap) |
| Pi: writer, jd-fix-agent, review-readability, review-reliability(-ext), review-resilience(-ext), research-analyst, research-verifier, cybersecurity | implementation, review, research, security sets per the scope proposal |
| External: frontend, architect, review-risk, jd-judge-a/b, research-scout, research-redactor | design/architecture, security risk, judgment, research, redaction |

Never touch: packaged trio (`gentle-ai-worker`, `gentle-ai-explore`, `gentle-ai-verify`)
— they get no skills; host roles `review-refuter`/`review-validator` — they have no `.md`.

## 3. Decide

- Assign only to roles whose domain matches the skill's cluster. Be deliberate:
  specialists carry ~10–40 domain-cluster skills; the orchestrator stays ~24 and
  only ever receives coordination/delivery/fleet/docs/research-routing skills.
- Never add a skill that is already assigned to a role.
- Never add anything to the packaged trio.
- Project skills need no assignment — they auto-appear for Pi agents.
- If no role clearly matches, recommend leaving it unassigned and say so explicitly.
- For external agents, prefer adding the path bullet only when their runtime
  (agy/claude) would actually read and use the skill.

## 4. Apply

- Pi agent: append the skill name to the `skills:` csv line in its `.md` frontmatter.
- External agent: append `- /home/wcnx/.agents/skills/<name>/SKILL.md` as a bullet
  under `## Skills available in this fleet`.
- Orchestrator: add the skill name to the `orchestrator` array in
  `~/.pi/agent/skills-scope.json`.
- Record every decision by appending one row to
  `~/Documents/gentle-profiles/skills-triage-log.md` (create the header below if the
  file does not exist). One row per skill, even when left unassigned:

```
| Date | Skill | Cluster | Assigned roles | Rationale / left-unassigned |
| --- | --- | --- | --- | --- |
```

## 5. Usage review

For periodic pruning, run the skills usage report:

```
skills-usage --days 180    # 6-month never-used review
skills-usage --days N      # custom window
```

Propose pruning or unassigning skills with zero uses in the window; record any
pruning decision in the triage log the same way.
