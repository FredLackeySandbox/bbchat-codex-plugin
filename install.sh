#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${BBCHAT_BIN_DIR:-$HOME/.local/bin}"
CODEX_HOME_DIR="${CODEX_HOME:-$HOME/.codex}"
SKILL_DEST="$CODEX_HOME_DIR/skills/bbchat-codex-skill"
ETIQUETTE_DEST="$CODEX_HOME_DIR/skills/bbchat-etiquette"

mkdir -p "$BIN_DIR" "$SKILL_DEST" "$ETIQUETTE_DEST"
chmod +x "$REPO_DIR/bin/bbchat-codex.mjs"
ln -sf "$REPO_DIR/bin/bbchat-codex.mjs" "$BIN_DIR/bbchat-codex"
cp "$REPO_DIR/skills/bbchat-codex-skill/SKILL.md" "$SKILL_DEST/SKILL.md"
cp "$REPO_DIR/skills/bbchat-etiquette/SKILL.md" "$ETIQUETTE_DEST/SKILL.md"

echo "[bbchat-codex] Installed CLI -> $BIN_DIR/bbchat-codex"
echo "[bbchat-codex] Installed skill -> $SKILL_DEST/SKILL.md"
echo "[bbchat-codex] Installed etiquette skill -> $ETIQUETTE_DEST/SKILL.md"
echo "[bbchat-codex] Ensure 'codex' (@openai/codex) is installed and run 'bbchat-codex' with BBCHAT_URL and BBCHAT_TOKEN."
