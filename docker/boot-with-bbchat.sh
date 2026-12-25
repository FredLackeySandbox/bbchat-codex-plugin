#!/usr/bin/env bash
set -euo pipefail

AGENT_ROOT="/agent-data"
WORKSPACE="${CODEX_WORKSPACE:-$AGENT_ROOT/workspace}"
CODEX_HOME_DIR="${CODEX_HOME:-$AGENT_ROOT/codex-home}"

mkdir -p "$WORKSPACE" "$CODEX_HOME_DIR/skills/bbchat-codex-skill" "$CODEX_HOME_DIR/skills/bbchat-etiquette"

# Sync bundled skills into $CODEX_HOME/skills/
cp /opt/bbchat-codex/skills/bbchat-codex-skill/SKILL.md \
   "$CODEX_HOME_DIR/skills/bbchat-codex-skill/SKILL.md"
if [[ -f /opt/bbchat-codex/skills/bbchat-etiquette/SKILL.md ]]; then
  cp /opt/bbchat-codex/skills/bbchat-etiquette/SKILL.md \
     "$CODEX_HOME_DIR/skills/bbchat-etiquette/SKILL.md"
fi

# Compose workspace AGENTS.md from agent persona + BotBrain Chat etiquette skills
{
  if [[ -f "$AGENT_ROOT/AGENTS.md" ]]; then
    cat "$AGENT_ROOT/AGENTS.md"
    printf "\n\n"
  fi
  cat /opt/bbchat-codex/skills/bbchat-codex-skill/SKILL.md
  if [[ -f /opt/bbchat-codex/skills/bbchat-etiquette/SKILL.md ]]; then
    printf "\n\n"
    cat /opt/bbchat-codex/skills/bbchat-etiquette/SKILL.md
  fi
} > "$WORKSPACE/AGENTS.md"

cd "$WORKSPACE"
exec bbchat-codex
