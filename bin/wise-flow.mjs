#!/usr/bin/env node
// Fork-local entrypoint: "wise flow" is the branded name of the gentle-shell TUI.
// Delegates to the upstream launcher without touching argv, env or behavior, so
// both commands stay interchangeable and upstream updates keep working.
import "./gentle-shell.mjs";
