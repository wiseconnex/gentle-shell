#!/usr/bin/env bash
# Sync local-config snapshot -> live user configuration locations.
# Usage: local-config/sync.sh [--apply]   (default: dry run)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APPLY=0
[ "${1:-}" = "--apply" ] && APPLY=1

copy() { # copy <relative source> <absolute destination>
  local src="$ROOT/$1" dst="$2"
  mkdir -p "$(dirname "$dst")"
  if [ "$APPLY" = 1 ]; then cp "$src" "$dst"; printf 'synced   %s -> %s\n' "$1" "$dst"
  else printf 'would cp %s -> %s\n' "$1" "$dst"; fi
}

for f in "$ROOT"/agents/*.md; do copy "agents/$(basename "$f")" "$HOME/.pi/agent/agents/$(basename "$f")"; done
copy pi-agent/AGENTS.md "$HOME/.pi/agent/AGENTS.md"
copy pi-agent/subagents.json "$HOME/.pi/agent/subagents.json"
copy pi-agent/skills-scope.json "$HOME/.pi/agent/skills-scope.json"
copy extensions/agents-check-hook.ts "$HOME/.pi/agent/extensions/agents-check-hook.ts"
for f in "$ROOT"/extensions/external-subagent/*; do
  name="$(basename "$f")"
  if [ "$name" = "canary.sh" ]; then copy "extensions/external-subagent/canary.sh" "$HOME/.pi/agent/extensions/external-subagent/scripts/canary.sh"
  else copy "extensions/external-subagent/$name" "$HOME/.pi/agent/extensions/external-subagent/$name"; fi
done
for f in "$ROOT"/skills/*/SKILL.md; do
  name="$(basename "$(dirname "$f")")"
  copy "skills/$name/SKILL.md" "$HOME/.agents/skills/$name/SKILL.md"
done
for f in "$ROOT"/bin/*; do
  name="$(basename "$f")"
  if [ "$APPLY" = 1 ]; then mkdir -p "$HOME/.local/bin"; cp "$f" "$HOME/.local/bin/$name"; chmod +x "$HOME/.local/bin/$name"; printf 'synced   bin/%s -> ~/.local/bin/%s\n' "$name" "$name"
  else printf 'would cp bin/%s -> ~/.local/bin/%s\n' "$name" "$name"; fi
done
for f in "$ROOT"/gentle-profiles/*; do
  name="$(basename "$f")"
  copy "gentle-profiles/$name" "$HOME/Documents/gentle-profiles/$name"
done
for name in profiles.json profile-fallbacks.json models.json sensitive-path-allow.json config-write-allow.json; do
  copy "gentle-profiles/$name" "$HOME/.pi/gentle-ai/$name"
done
echo "done (apply=$APPLY). Restart Gentle Shell to load extension/catalog changes."