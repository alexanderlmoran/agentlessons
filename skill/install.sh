#!/usr/bin/env bash
# Installs the AgentLessons skill for Claude Code and puts the three commands on your PATH.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$HOME/.claude/skills/agentlessons"
cp "$HERE/skill/SKILL.md" "$HOME/.claude/skills/agentlessons/SKILL.md"
for n in agentlessons-query agentlessons-done; do mkdir -p "$HOME/.claude/skills/$n"; cp "$HERE/skill/skills/$n/SKILL.md" "$HOME/.claude/skills/$n/SKILL.md"; done
chmod +x "$HERE"/skill/*.mjs "$HERE"/skill/bin/*.mjs
(cd "$HERE" && npm link --silent)
echo "Installed. Try: agentlessons-query \"some error text\"  then  agentlessons-pull <ID>"
echo "Any AI client: MCP server  node $HERE/skill/mcp.mjs"
echo "Optional (Claude Code): run  agentlessons install-hooks  to capture hard fixes automatically (no tokens; you review them with  agentlessons inbox)."
echo "Optional: add skill/stop-hook.mjs as a Stop hook so a query is never left unreported."
