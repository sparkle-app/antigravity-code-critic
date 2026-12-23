#!/usr/bin/env bash
set -euo pipefail

LOCAL_MODE=0
for arg in "$@"; do
  case "$arg" in
    --local) LOCAL_MODE=1 ;;
  esac
done

if [ "$LOCAL_MODE" -eq 1 ]; then
  BASE_DIR="$(pwd)/.agent"
  FILES=(
    "$BASE_DIR/agents/code-critic-subagent.md"
    "$BASE_DIR/rules/code-critic-subagent-rule.md"
    "$BASE_DIR/tools/impact_map_cli.mjs"
  )
else
  FILES=(
    "$HOME/.gemini/config/agents/code-critic-subagent.md"
    "$HOME/.gemini/config/rules/code-critic-subagent-rule.md"
    "$HOME/.gemini/antigravity/tools/impact_map_cli.mjs"
  )
fi

for f in "${FILES[@]}"; do
  if [ -f "$f" ]; then
    rm -f "$f"
    echo "Удалён: $f"
  else
    echo "Не найден (пропущен): $f"
  fi
done

echo "Удаление Code Critic завершено."
