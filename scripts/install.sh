#!/usr/bin/env bash
# Idempotent installer for herdr-swarm skill, Herdr Core role templates,
# and the native Herdr App swarm-board mod.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

CLAUDE_SKILLS_DIR="${HOME}/.claude/skills"
GEMINI_SKILLS_DIR="${HOME}/.gemini/config/skills"
HERDR_TEMPLATES_DIR="${HOME}/.config/herdr-core/templates"
HERDR_MOD_DIR="${HOME}/.config/herdr-app/mods/swarm-board"

echo "[herdr-swarm] Installing from: $SKILL_DIR"

# 1. Symlink skill into Claude Code & Antigravity/Gemini skills folders
mkdir -p "$CLAUDE_SKILLS_DIR" "$GEMINI_SKILLS_DIR"
ln -sfn "$SKILL_DIR" "$CLAUDE_SKILLS_DIR/herdr-swarm"
ln -sfn "$SKILL_DIR" "$GEMINI_SKILLS_DIR/herdr-swarm"
echo "  - Linked skill -> $CLAUDE_SKILLS_DIR/herdr-swarm"
echo "  - Linked skill -> $GEMINI_SKILLS_DIR/herdr-swarm"

# 2. Install Herdr Core role templates (claude / codex --no-daemon --approve-for-me)
mkdir -p "$HERDR_TEMPLATES_DIR"
for tmpl in "$SKILL_DIR"/assets/templates/swarm-*.md; do
  base="$(basename "$tmpl")"
  cp "$tmpl" "$HERDR_TEMPLATES_DIR/$base"
  echo "  - Installed template -> $HERDR_TEMPLATES_DIR/$base"
done

# 3. Install Herdr App native swarm-board mod (including SVG icons)
mkdir -p "$HERDR_MOD_DIR"
cp "$SKILL_DIR/assets/mods/swarm-board/mod.json" "$HERDR_MOD_DIR/mod.json"
cp "$SKILL_DIR/assets/mods/swarm-board/main.js" "$HERDR_MOD_DIR/main.js"
rm -rf "$HERDR_MOD_DIR/icons"
cp -R "$SKILL_DIR/assets/mods/swarm-board/icons" "$HERDR_MOD_DIR/icons"
echo "  - Installed mod -> $HERDR_MOD_DIR"

# 4. Ensure scripts are executable
chmod +x "$SKILL_DIR/scripts/swarmctl.py" "$SKILL_DIR/scripts/install.sh" "$SKILL_DIR/scripts/test_swarmctl.py"

echo "[herdr-swarm] Done. Run 'hc templates --json' and 'herdr-app check \"$HERDR_MOD_DIR\"' to verify."
