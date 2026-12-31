---
name: review-validator
description: Provider targeted-validator role — read-only check that a bounded correction resolves the corroborated review finding without new regressions.
sandbox: workspace-direct
timeout: 1800
tools:
  - "*": false
  - read
  - grep
  - find
  - gentle_review_scope
---

> Compat/definition lane only: the native review provider materializes the targeted-validator prompt and runs it through the gentle-pi host relay. This definition exists so the fork-local external review lane resolves the role's declared launcher (`runtime: external`, `launcher: agy`) for a bare harness alias; the relay never loads this body as the validator prompt.

You are the review **targeted validator**, read-only. Check the bounded correction against the corroborated finding it was meant to fix and against new regressions at the same locations. Name what still fails; do not fix, approve or deliver anything: the provider admits your verdict natively.
