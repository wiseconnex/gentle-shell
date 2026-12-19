# review external lane — native host relay honors external claude agents

Repo: gentle-shell/ (branch local/integration). Fork-local change in gentle-pi review capture.

## Specs

S1. RDD (the native Pi host relay) accepts external models for ANY review role/routing key (review-risk, review-readability, review-reliability, review-resilience, review-refuter, review-validator, any review-* key), not just a single hardcoded role. Lane selection, ordered:
   a. an explicit harness ref `harness/model` whose harness is an external launcher kind (claude, claude-code, agy, codex) always runs the external lane with that harness and model;
   b. a bare model alias with no Pi provider prefix (e.g. `opus`, `sonnet`, `gemini-4-neon-high`) runs the external lane using the launcher declared by that role's agent definition (`runtime: external`, `launcher: claude|claude-code|agy|codex`), passing the alias as the harness model;
   c. a `provider/id` that resolves in the live Pi model registry keeps the in-process lane unchanged;
   d. anything else (unresolvable model, external alias with no external agent launcher) is refused typed before materialize, fail-closed, exactly as today.

S2. The external reviewer receives the provider-materialized reviewer prompt (same bytes as the in-process lane), runs headless with cwd = the request's `targetCwd`, and gets the tools and skills it needs but bounded to read-only review work: claude gets only `Read,Grep,Glob,Skill` (`--tools` + `--allowed-tools`) with `--setting-sources user,project` so user/project skills resolve (no Bash/Edit/Write/NotebookEdit/WebFetch, no accept-edits permission mode); agy runs `--mode plan` without skip-permissions; codex runs `--sandbox read-only`. It honors the existing reviewer timeout bound and abort signal, and its final text becomes the captured reviewer result submitted through the existing host-relay submit path. Non-zero exit, timeout, empty output and spawn failure surface through the existing typed relay failure kinds so the existing blocker diagnostics apply.

S3. Existing provider/id routing is unchanged: `nan/...` and `openai-codex/...` selections still run in-process through the live model registry, and a routing entry with no model is still refused typed before materialize.

S4. Fork-local discipline (FORK-CUSTOMIZATIONS.md): prefer a new module (`lib/review-external-reviewer.ts`) plus minimal hooks in `lib/review-host-relay.ts` and the request builder in `extensions/gentle-ai.ts`; do not reformat or move upstream code. Record the new layer in the feature doc.

S5. Tests: unit tests cover S1–S3 (alias + external claude routes to the external runner; provider/id keeps in-process; missing model refused; failure/timeout mapping). Existing review host-relay and gentle-ai extension tests stay green. Rebuild runtime modules with `node scripts/build-runtime-modules.mjs --write` when library modules changed.

S6. User's original words, verbatim: "no entiendo explica con claridad mi desicion original de los modelos es la que vale y si escogi claude externo opus esa es la qwue va", "Has que sirva es nuestro fork y podemos cambiar el codigo" and "RDD debe poder aceptar modelos exxternos en cualquier role".

## Tasks

- T1 (S1, S4): detect external-claude role routing and route the lens capture to an external reviewer runner.
- T2 (S2, S3): external runner implementation + failure mapping; in-process lane untouched.
- T3 (S5): tests + runtime module rebuild + focused checks.
- T4: parent commits, fork-sync, restart note, then resume native review of the wise dots slices.

## Implementation record (T1–T3, fork-local layer)

Files and symbols of the new layer (follows FORK-CUSTOMIZATIONS.md's "new module + minimal hooks" rule; the TUI fork table there should gain one row: "Review external lane" with the files below):

| Piece | Where |
| --- | --- |
| Lane resolution + external runner | `lib/review-external-reviewer.ts` (new): `EXTERNAL_REVIEWER_HARNESS_KINDS` (reuses `HARNESS_KINDS` from `lib/external-attempt.ts`), `resolveExternalReviewerLane` (S1 a–d), `externalReviewerInvocation` (read-only per harness: claude `-p --output-format text --model`, no permission-mode flag; codex `--sandbox read-only`; agy without `--mode accept-edits`/`--dangerously-skip-permissions`), `runExternalReviewer` (prompt bytes on stdin, cwd/env from the request, SIGTERM→SIGKILL grace, abort signal, 4 MiB output bound reused from `INPROCESS_REVIEWER_OUTPUT_MAX_BYTES`) |
| Relay hooks | `lib/review-host-relay.ts`: `ReviewHostRelayRequest.externalReviewer?: ExternalReviewerLane`; `validateReviewerSelectionConfiguration` accepts the external lane (unknown harness / empty model → `reviewer-config-invalid` typed, before materialize) and leaves the provider/id path byte-identical; `prepareReviewHostRelaySlot` gained an injectable third `runExternalReviewerFn` seam and runs the external lane after materialize, mapping refusals onto existing kinds (`PI_FAILED`, `PI_TIMED_OUT`, `REVIEWER_ABORTED`, `REVIEWER_EMPTY_OUTPUT`, `REVIEWER_OUTPUT_TOO_LARGE`) |
| Request builder | `extensions/gentle-ai.ts`: `externalReviewLauncherForRole` (agent-definition frontmatter lookup via `listDiscoverableAgents` + `parseFrontmatter`, honors `GENTLE_PI_AGENT_HOME`), threaded through both relay request builders (`executeReviewHostRelayCapture` and the grouped capture) as a lazy 4th arg to `reviewHostRelaySelection` |
| Tests | `tests/review-external-reviewer.test.ts` (29 tests: S1 a–d at lane, relay and extension level; S2 invocation/read-only posture, prompt bytes, failure/timeout mapping; S3 in-process guard) |

## Log

L1. "no entiendo explica con claridad mi desicion original de los modelos es la que vale y si escogi claude externo opus esa es la qwue va"
L2. "Has que sirva es nuestro fork y podemos cambiar el codigo"
L4. "RDD debe poder aceptar modelos exxternos en cualquier role"
L4b. "no necesito visibilidad si nos ahorramos pasar por herdr mejor, pero si que pueda tener acceso a herramientas y skills necesarios acotados"
L3. Context: native review of wise dots slice 2155d38 blocked with `Invalid model selection "opus" for review-risk; expected the "provider/id" shape` (gentle-pi lib/inprocess-reviewer.ts:390 via lib/review-host-relay.ts:608); review-risk is configured as external claude/opus in ~/.pi/agent/agents/review-risk.md + subagents.json + models.json. Config must NOT be changed; the relay must honor it.

L5. (2026-12-18) Implemented by gentle-ai-worker; parent checks: node --experimental-strip-types --test (review-external-reviewer + review-host-relay + routing + inprocess-reviewer + external-attempt) 247 pass / 0 fail; node scripts/check-types.mjs 0 diagnostics; build-runtime-modules --check reports runtime matches sources (28 modules; review-host-relay/extension are not part of generated set). Note: gentle-ai.test.ts has 26 pre-existing ambient failures, differential vs base confirmed by worker. Installed copies need gentle-fork-sync and a TUI session restart to load the new extension.
