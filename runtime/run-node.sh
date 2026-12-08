#!/bin/sh
set -eu
for candidate in "${ORCHESTRA_NODE:-}" "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node; do
  [ -n "$candidate" ] && [ -x "$candidate" ] || continue
  if "$candidate" -e 'if (!process.features.typescript) process.exit(1)' 2>/dev/null; then
    exec "$candidate" "$@"
  fi
done
echo "Orchestra requires Node 22.18+ or Node 24 with native TypeScript support. Set ORCHESTRA_NODE." >&2
exit 1
