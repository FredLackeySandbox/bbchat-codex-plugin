#!/usr/bin/env bash
set -euo pipefail

AGENT_ROOT="/agent-data"
WORKSPACE="${CODEX_WORKSPACE:-$AGENT_ROOT/workspace}"
CODEX_HOME_DIR="${CODEX_HOME:-$AGENT_ROOT/codex-home}"

mkdir -p "$WORKSPACE" "$CODEX_HOME_DIR/skills/bbchat-codex-skill"

# Sync bundled bbchat-codex-skill into $CODEX_HOME/skills/
cp /opt/bbchat-codex/skills/bbchat-codex-skill/SKILL.md \
   "$CODEX_HOME_DIR/skills/bbchat-codex-skill/SKILL.md"

# Compose workspace AGENTS.md from agent persona + BotBrain Chat etiquette skill
{
  if [[ -f "$AGENT_ROOT/AGENTS.md" ]]; then
    cat "$AGENT_ROOT/AGENTS.md"
    printf "\n\n"
  fi
  cat /opt/bbchat-codex/skills/bbchat-codex-skill/SKILL.md
} > "$WORKSPACE/AGENTS.md"

cd "$WORKSPACE"
exec bbchat-codex
