#!/usr/bin/env bash
set -euo pipefail

REPO_BASE="${AC_REPO_BASE:-https://raw.githubusercontent.com/sparkle-app/antigravity-code-critic/main/src}"
LOCAL_MODE=0

for arg in "$@"; do
  case "$arg" in
    --local) LOCAL_MODE=1 ;;
  esac
done

if [ "$LOCAL_MODE" -eq 1 ]; then
  BASE_DIR="$(pwd)/.agent"
  AGENTS_DIR="$BASE_DIR/agents"
  RULES_DIR="$BASE_DIR/rules"
  TOOLS_DIR="$BASE_DIR/tools"
  SCOPE_NAME="локально в проект ($BASE_DIR)"
else
  AGENTS_DIR="$HOME/.gemini/config/agents"
  RULES_DIR="$HOME/.gemini/config/rules"
  TOOLS_DIR="$HOME/.gemini/antigravity/tools"
  SCOPE_NAME="глобально ($HOME/.gemini)"
fi

mkdir -p "$AGENTS_DIR" "$RULES_DIR" "$TOOLS_DIR"

AGENT_PATH="$AGENTS_DIR/code-critic-subagent.md"
RULE_PATH="$RULES_DIR/code-critic-subagent-rule.md"
IMPACT_CLI_PATH="$TOOLS_DIR/impact_map_cli.mjs"

curl -fsSL "$REPO_BASE/agents/code-critic-subagent.md" -o "$AGENT_PATH"
curl -fsSL "$REPO_BASE/tools/impact_map_cli.mjs" -o "$IMPACT_CLI_PATH"

if [ "$LOCAL_MODE" -eq 1 ]; then
  RULE_CLI_PATH=".agent/tools/impact_map_cli.mjs"
else
  RULE_CLI_PATH="$IMPACT_CLI_PATH"
fi

ESCAPED_CLI_PATH="$(printf '%s' "$RULE_CLI_PATH" | sed 's/[\\&|]/\\&/g')"
curl -fsSL "$REPO_BASE/rules/code-critic-subagent-rule.md" \
  | sed "s|{{IMPACT_CLI_PATH}}|${ESCAPED_CLI_PATH}|g" > "$RULE_PATH"

echo "Code Critic установлен $SCOPE_NAME:"
echo "  Субагент          : $AGENT_PATH"
echo "  Правило           : $RULE_PATH"
echo "  CLI-анализатор    : $IMPACT_CLI_PATH"

if ! command -v node >/dev/null 2>&1; then
  echo "Внимание: Node.js не найден в PATH. Для автоматического расчёта IMPACT_REPORT установите Node.js 18+." >&2
fi
