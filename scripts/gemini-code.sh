#!/usr/bin/env bash
# Let Gemini (Antigravity CLI) implement a task prompt in an isolated copy of
# the repo. The copy is a git clone, so .env, nodes/*.env and .run are not in
# it, and bubblewrap hides the real home directory. The result is a diff to
# audit; nothing is applied here.
#   scripts/gemini-code.sh prompts/T3-H2a.md [model]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
PROMPT="$(realpath "${1:?prompt file}")"
MODEL="${2:-gemini-4-hydrogen-high}"
NAME="$(basename "$PROMPT" .md)"
WORK="$HOME/.cache/evalnet-gemini/$NAME"
[ -d "$WORK" ] || git clone -q --no-hardlinks . "$WORK"
# Node packages: installed here from the lockfile (no install scripts), because
# the sandbox has no package store and Gemini must not choose dependencies.
[ -d "$WORK/node_modules" ] || pnpm -C "$WORK" install --frozen-lockfile --ignore-scripts --silent
NODE_DIR="$(dirname "$(dirname "$(realpath "$(command -v node)")")")"
AGY="$(realpath "$(command -v agy)")"
STATE="$HOME/.gemini/antigravity-cli"

BIND=(--bind "$STATE/antigravity-oauth-token" "$STATE/antigravity-oauth-token"
  --ro-bind "$STATE/installation_id" "$STATE/installation_id")
for d in builtin bin; do
  [ -e "$STATE/$d" ] && BIND+=(--ro-bind "$STATE/$d" "$STATE/$d")
done
DNS="$(realpath /etc/resolv.conf)"
CMD=("$AGY" --no-server --mode auto --model "$MODEL" --output-format text
  --print="Read the task below and complete it in this repository.

$(cat "$PROMPT")")
# SANDBOX_CHECK='<shell command>' runs that instead of Gemini.
[ -z "${SANDBOX_CHECK:-}" ] || CMD=(bash -c "$SANDBOX_CHECK")
bwrap --die-with-parent --unshare-pid --proc /proc --dev /dev --tmpfs /tmp \
  --ro-bind /usr /usr --ro-bind /etc /etc --symlink usr/bin /bin --symlink usr/lib /lib \
  --symlink usr/lib64 /lib64 --ro-bind-try "$DNS" "$DNS" \
  --tmpfs "$HOME" --ro-bind "$AGY" "$AGY" --tmpfs "$STATE" "${BIND[@]}" \
  --ro-bind "$HOME/.rustup" "$HOME/.rustup" --ro-bind "$HOME/.cargo/bin" "$HOME/.cargo/bin" \
  --ro-bind "$HOME/.cargo/registry" "$HOME/.cargo/registry" \
  --ro-bind "$NODE_DIR" "$NODE_DIR" --bind "$WORK" "$WORK" --chdir "$WORK" \
  --clearenv --setenv HOME "$HOME" --setenv PATH "$NODE_DIR/bin:$HOME/.cargo/bin:/usr/local/bin:/usr/bin:/bin" \
  --setenv CARGO_NET_OFFLINE true --setenv LANG C.UTF-8 \
  "${CMD[@]}"
echo "--- changed files in $WORK"
git -C "$WORK" status --short
