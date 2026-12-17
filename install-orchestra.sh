#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
host=${1:-}
pinned=${2:-}
project=${pinned:-"$PWD"}
project=$(CDPATH='' cd -- "$project" && pwd)
node=${ORCHESTRA_NODE:-node}
node=$(command -v "$node")
"$node" -e 'if (!process.features.typescript) process.exit(1)' || {
  echo 'Orchestra needs Node 22.18+ or Node 24. Set ORCHESTRA_NODE to a working executable.' >&2
  exit 1
}
[ "$host" ] || { echo "Usage: $0 codex|agy|copilot|gemini|qwen|claude|opencode|junie|kimi [project]" >&2; exit 2; }

# Use the host CLI's installer where available. Registration is scoped to this project where supported.
set -- "$node" "$root/orchestra.mjs" mcp --host "$host"
# These register once for the person: without a project, the server works in the folder of each session.
case "$host" in
  codex|agy|copilot|opencode|junie|kimi) [ -z "$pinned" ] || set -- "$@" --cwd "$project" ;;
  *) set -- "$@" --cwd "$project" ;;
esac
cd -- "$project"
case "$host" in
  codex)
    codex mcp add orchestra -- "$@"
    if [ -n "$pinned" ]; then
      "$node" "$root/runtime/codex-session.mjs" install "$project"
    else
      "$node" "$root/runtime/codex-session.mjs" install
    fi
    echo 'Orchestra SessionStart registered. In Codex, review and trust it once in /hooks.'
    ;;
  agy|copilot)
    exec "$host" mcp add orchestra -- "$@"
    ;;
  gemini|qwen)
    exec "$host" mcp add --scope project orchestra "$@"
    ;;
  claude)
    exec claude mcp add --scope local orchestra -- "$@"
    ;;
  opencode|junie|kimi)
    "$node" --input-type=module - "$host" "$@" <<'JS'
const [host, command, ...args] = process.argv.slice(2)
const stdio = { command, args }
const config = host === 'opencode'
  ? { mcp: { orchestra: { type: 'local', command: [command, ...args], enabled: true } } }
  : { mcpServers: { orchestra: stdio } }
console.log(JSON.stringify(config, null, 2))
JS
    ;;
  *) echo "Unsupported host: $host" >&2; exit 2 ;;
esac
