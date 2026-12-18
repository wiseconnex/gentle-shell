#!/usr/bin/env bash
# Canary for the external-subagent extension: re-applies the /gentle:agents
# fences if missing and probes every registered launcher with an ACK task.
# Run after every gentle-shell / gentle-ai / external CLI update.
set -uo pipefail

EXT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# Both installs carry the fenced /gentle:profiles patch: plain `pi` uses the
# agent npm copy; gentle-shell loads its own bundled gentle-pi. An update of
# either replaces the file, so check every existing root.
GENTLE_PI_ROOTS=("${GENTLE_PI_DIR:-$HOME/.pi/agent/npm/node_modules/gentle-pi}")
for bundled in "$HOME"/.gentle-shell/versions/*/node_modules/gentle-pi; do
  [ -d "$bundled" ] && GENTLE_PI_ROOTS+=("$bundled")
done
PATCH_AGENTS="$EXT_DIR/gentle-agents-selector.patch"
PATCH_AI="$EXT_DIR/gentle-ai-selector.patch"
PATCH_NAN="$EXT_DIR/nan-provider-live-catalog.patch"

fail=0

# 1) Patch fences (both extension files)
check_fences() {
  local file="$1" patch="$2" name="$3"
  if [ ! -f "$file" ]; then echo "$name: file missing (skipping)"; return; fi
  if grep -q "external-subagent: begin" "$file"; then
    echo "$name fences: present"
  elif [ -f "$patch" ]; then
    if patch --dry-run -p1 "$file" < "$patch" >/dev/null 2>&1; then
      echo "$name fences: MISSING (re-apply with: patch $file < $patch)"
      fail=1
    else
      echo "$name fences: MISSING and patch does not apply cleanly — regenerate"
      fail=1
    fi
  else
    echo "$name fences: MISSING and no patch file stored"
    fail=1
  fi
}
# gentle-agents.ts carries no fences since the /gentle:profiles in-panel
# integration (runtime lives in gentle-ai.ts only).
# Fork-owned files are symlinked into each install by gentle-fork-sync; a
# missing link means an update replaced them with upstream's copy.
if [ -x "$HOME/.local/bin/gentle-fork-sync" ]; then
  if "$HOME/.local/bin/gentle-fork-sync" --check >/dev/null 2>&1; then
    echo "fork wiring: ok (both installs linked to the fork)"
  else
    "$HOME/.local/bin/gentle-fork-sync" >/dev/null 2>&1 || true
    if "$HOME/.local/bin/gentle-fork-sync" --check >/dev/null 2>&1; then
      echo "fork wiring: MISSING — relinked to the fork (restart the session)"
    else
      echo "fork wiring: MISSING — restore the fork checkout at $HOME/src/gentle-shell"
    fi
    fail=1
  fi
else
  for root in "${GENTLE_PI_ROOTS[@]}"; do
    label="$(basename "$(dirname "$(dirname "$root")")")/$(node -p "require('$root/package.json').version" 2>/dev/null || echo '?')"
    check_fences "$root/extensions/gentle-ai.ts" "$PATCH_AI" "gentle-ai@$label"
    check_fences "$root/lib/nan-provider.ts" "$PATCH_NAN" "nan-provider@$label"
  done
fi

# 2) Launcher probes: trivial ACK dispatch through the real tool path
probe() {
  local name="$1"
  local result
  result=$(bun -e "
import { loadAgents } from '$EXT_DIR/index.ts';
import { runExternal } from '$EXT_DIR/launchers.ts';
const a = loadAgents('$HOME/.pi/agent/agents').find(x => x.name === '$name');
if (!a) { console.log('agent-missing'); process.exit(0); }
const r = await runExternal({ agent: a, task: 'Reply with the single word ACK.', cwd: '/tmp', timeoutSeconds: 120 });
console.log('exit=' + r.exitCode + ' ack=' + (r.output.trim().startsWith('ACK') ? 'yes' : 'no'));
" 2>/dev/null)
  echo "$name: $result"
  case "$result" in *exit=0*ack=yes*) ;; *) fail=1 ;; esac
}

# Probe one agent per launcher family when definitions exist.
for agent in architect review-reliability-ext; do
  if [ -f "$HOME/.pi/agent/agents/$agent.md" ] && grep -q "^runtime: external" "$HOME/.pi/agent/agents/$agent.md"; then
    probe "$agent"
  else
    echo "$agent: skipped (no external definition)"
  fi
done

# herdr is intentionally not probed here: its submission mutates a live pane.
echo "herdr: skipped (live pane; probe manually)"

exit $fail
