#!/bin/sh
# Claude Code handles sign-in in the user's terminal and browser.
set -eu
if [ "$#" -ne 0 ]; then
  echo 'Usage: faro-server claude login' >&2
  exit 2
fi
cli=$(command -v claude) || cli=
case "$cli" in /*) ;; *) cli= ;; esac
if [ ! -x "$cli" ]; then
  for candidate in "${HOME:?}/.local/bin/claude" /opt/homebrew/bin/claude /usr/local/bin/claude /usr/bin/claude; do
    if [ -x "$candidate" ] && [ -f "$candidate" ]; then cli=$candidate; break; fi
  done
fi
if [ ! -f "$cli" ] || [ ! -x "$cli" ]; then
  echo 'Install Claude Code on this base: https://code.claude.com/docs/en/setup' >&2
  exit 127
fi
exec "$cli" auth login --claudeai
