#!/usr/bin/env bash
# Install topencode and tclaude locally: bootstrap Bun if needed, build, and
# install to ~/.local/bin. Both binaries are built from this one repo.
#
# Usage:
#   ./install.sh                  # install both
#   ./install.sh topencode        # only topencode
#   ./install.sh tclaude          # only tclaude
#   ./install.sh --mirror         # force the China (npmmirror) download mirror
#   ./install.sh --no-mirror      # force the official bun.sh installer
#   ./install.sh --prefix DIR     # install somewhere other than ~/.local/bin
#   ./install.sh --skip-shell-rc  # do not touch shell rc files
#   ./install.sh --dry-run        # report what would happen, change nothing
set -euo pipefail

BUN_MIN="1.3.0"
TMUX_MIN="3.0"
MIRROR_BASE="https://registry.npmmirror.com/-/binary/bun"
MIRROR_HOSTS="registry.npmmirror.com,npmmirror.com"

PREFIX="${HOME}/.local/bin"
MIRROR_MODE="auto"
SKIP_SHELL_RC=0
DRY_RUN=0
PRODUCTS="topencode tclaude"

C_OK=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'; C_DIM=$'\033[2m'; C_OFF=$'\033[0m'
[ -t 1 ] || { C_OK=""; C_WARN=""; C_ERR=""; C_DIM=""; C_OFF=""; }

ok()   { printf '%s✓%s %s\n' "$C_OK" "$C_OFF" "$*"; }
warn() { printf '%s!%s %s\n' "$C_WARN" "$C_OFF" "$*"; }
err()  { printf '%s✗%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; }
info() { printf '  %s%s%s\n' "$C_DIM" "$*" "$C_OFF"; }
step() { printf '\n%s\n' "$*"; }
die()  { err "$*"; exit 1; }

run() {
  if [ "$DRY_RUN" = 1 ]; then info "would run: $*"; return 0; fi
  "$@"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --mirror)        MIRROR_MODE="force" ;;
    --no-mirror)     MIRROR_MODE="never" ;;
    --prefix)        [ $# -ge 2 ] || die "--prefix needs a directory"; PREFIX="$2"; shift ;;
    --skip-shell-rc) SKIP_SHELL_RC=1 ;;
    topencode)       PRODUCTS="topencode" ;;
    tclaude)         PRODUCTS="tclaude" ;;
    --dry-run)       DRY_RUN=1 ;;
    -h|--help)       sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)               die "unknown option: $1 (try --help)" ;;
  esac
  shift
done

cd "$(dirname "$0")"
[ -f package.json ] || die "run this from the topencode repo root (package.json not found)"

# Compare dotted versions: returns 0 if $1 >= $2.
version_ge() {
  [ "$1" = "$2" ] && return 0
  local w
  w=$(printf '%s\n%s\n' "$1" "$2" | sort -V 2>/dev/null | head -1) || return 1
  [ "$w" = "$2" ]
}

# tmux reports things like "tmux 3.4a" or "tmux next-3.7"; keep only digits and dots.
normalize_version() { printf '%s' "$1" | sed 's/[^0-9.]//g; s/\.$//'; }

step "Checking prerequisites"

missing=""
command -v tmux >/dev/null 2>&1 || missing="$missing tmux"
command -v unzip >/dev/null 2>&1 || missing="$missing unzip"
command -v curl >/dev/null 2>&1 || missing="$missing curl"
if [ -n "$missing" ]; then
  err "missing required command(s):$missing"
  info "Debian/Ubuntu: sudo apt install$missing"
  info "Fedora:        sudo dnf install$missing"
  info "macOS:         brew install$missing"
  exit 1
fi

TMUX_RAW=$(tmux -V 2>/dev/null | awk '{print $2}')
TMUX_VER=$(normalize_version "$TMUX_RAW")
if version_ge "$TMUX_VER" "$TMUX_MIN"; then
  ok "tmux $TMUX_RAW"
else
  die "tmux >= $TMUX_MIN required (found ${TMUX_RAW:-none})"
fi

SHELL_BIN_NAME="${TOPENCODE_SHELL:-${TCLAUDE_SHELL:-zsh}}"
if command -v "$SHELL_BIN_NAME" >/dev/null 2>&1; then
  ok "$SHELL_BIN_NAME present"
else
  warn "$SHELL_BIN_NAME not found — topencode uses it for the right-hand pane"
  info "install it, or set TOPENCODE_SHELL to a shell you have (e.g. bash)"
fi

# The agent binaries this install will drive. A missing one is a warning, not a
# failure: the dashboard reports it at open time with a readable reason.
find_bin() {
  local name="$1"; shift
  if command -v "$name" >/dev/null 2>&1; then command -v "$name"; return; fi
  local c
  for c in "$@"; do
    [ -x "$c" ] && { printf '%s' "$c"; return; }
  done
  return 1
}

if printf '%s\n' $PRODUCTS | grep -qx topencode; then
  OPENCODE_PATH="$(find_bin opencode \
    "$HOME/.opencode/bin/opencode" "$HOME/.local/bin/opencode" \
    "$HOME/.bun/bin/opencode" "/usr/local/bin/opencode" "/opt/homebrew/bin/opencode" || true)"
  if [ -n "$OPENCODE_PATH" ]; then
    ok "opencode at $OPENCODE_PATH"
  else
    warn "opencode not found — topencode needs it at runtime"
    info "install: https://github.com/sst/opencode"
  fi
fi

if printf '%s\n' $PRODUCTS | grep -qx tclaude; then
  CLAUDE_PATH="$(find_bin claude \
    "$HOME/.local/bin/claude" "$HOME/.claude/local/claude" \
    "/usr/local/bin/claude" "/opt/homebrew/bin/claude" || true)"
  if [ -n "$CLAUDE_PATH" ]; then
    ok "claude at $CLAUDE_PATH"
  else
    warn "claude not found — tclaude needs it at runtime"
    info "install: https://claude.com/claude-code"
  fi
fi

step "Checking Bun"

bun_version() { "$1" --version 2>/dev/null | head -1 | tr -d '[:space:]'; }

BUN_CMD=""
for cand in bun "$HOME/.bun/bin/bun"; do
  if command -v "$cand" >/dev/null 2>&1 || [ -x "$cand" ]; then
    v=$(bun_version "$cand" || true)
    if [ -n "$v" ] && version_ge "$v" "$BUN_MIN"; then
      BUN_CMD="$cand"; ok "bun $v ($cand)"; break
    elif [ -n "$v" ]; then
      warn "bun $v at $cand is older than $BUN_MIN"
    fi
  fi
done

# Decide whether to use the mirror. "auto" probes the official installer and
# falls back when it is unreachable or slow, which is the common case in CN.
should_use_mirror() {
  case "$MIRROR_MODE" in
    force) return 0 ;;
    never) return 1 ;;
  esac
  info "probing bun.sh reachability..."
  if curl -fsSL --max-time 8 -o /dev/null "https://bun.sh/install"; then
    info "bun.sh reachable"
    return 1
  fi
  info "bun.sh unreachable — using npmmirror"
  return 0
}

install_bun_official() {
  info "installing bun via bun.sh"
  curl -fsSL https://bun.sh/install | bash
}

install_bun_mirror() {
  # npmmirror hosts the same release zips as GitHub. Bypass any proxy for these
  # hosts, since a foreign proxy defeats the point of a domestic mirror.
  local no_proxy_all="${no_proxy:-},${MIRROR_HOSTS}"
  export no_proxy="$no_proxy_all" NO_PROXY="$no_proxy_all"

  local arch target
  arch="$(uname -m)"
  case "$(uname -s)" in
    Linux)  case "$arch" in
              x86_64|amd64) target="bun-linux-x64" ;;
              aarch64|arm64) target="bun-linux-aarch64" ;;
              *) die "unsupported Linux arch for mirror install: $arch" ;;
            esac ;;
    Darwin) case "$arch" in
              x86_64) target="bun-darwin-x64" ;;
              arm64)  target="bun-darwin-aarch64" ;;
              *) die "unsupported macOS arch for mirror install: $arch" ;;
            esac ;;
    *) die "unsupported OS for mirror install: $(uname -s)" ;;
  esac

  info "resolving latest bun from npmmirror"
  local latest
  latest=$(curl -fsSL --max-time 20 "$MIRROR_BASE/" \
    | grep -oE 'bun-v[0-9]+\.[0-9]+\.[0-9]+/' \
    | tr -d '/' | sed 's/^bun-v//' \
    | sort -V | tail -1)
  [ -n "$latest" ] || die "could not determine latest bun version from npmmirror"
  info "latest is $latest ($target)"

  local tmpd
  tmpd=$(mktemp -d)
  # shellcheck disable=SC2064
  trap "rm -rf '$tmpd'" RETURN

  curl -fsSL --max-time 300 \
    "$MIRROR_BASE/bun-v$latest/$target.zip" -o "$tmpd/bun.zip" \
    || die "download failed from npmmirror"

  ( cd "$tmpd" && unzip -oq bun.zip ) || die "unzip failed"
  mkdir -p "$HOME/.bun/bin"
  mv -f "$tmpd/$target/bun" "$HOME/.bun/bin/bun" || die "could not install bun binary"
  chmod +x "$HOME/.bun/bin/bun"
  ln -sf "$HOME/.bun/bin/bun" "$HOME/.bun/bin/bunx"
  ok "bun $latest installed to ~/.bun/bin/bun"
}

if [ -z "$BUN_CMD" ]; then
  if [ "$DRY_RUN" = 1 ]; then
    info "would install bun (mode: $MIRROR_MODE)"
    BUN_CMD="bun"
  else
    if should_use_mirror; then
      install_bun_mirror
    else
      install_bun_official || { warn "official installer failed, trying npmmirror"; install_bun_mirror; }
    fi
    BUN_CMD="$HOME/.bun/bin/bun"
    [ -x "$BUN_CMD" ] || die "bun install appeared to succeed but $BUN_CMD is missing"
    ok "bun $("$BUN_CMD" --version)"
  fi
fi

export PATH="$HOME/.bun/bin:$PATH"

step "Installing dependencies"

# Point bun at npmmirror for this build only when the mirror is warranted.
BUN_ENV=()
if [ "$MIRROR_MODE" = "force" ] || { [ "$MIRROR_MODE" = "auto" ] && ! curl -fsSL --max-time 8 -o /dev/null https://registry.npmjs.org 2>/dev/null; }; then
  info "using npmmirror registry for bun install"
  BUN_ENV=(env "BUN_CONFIG_REGISTRY=https://registry.npmmirror.com" "no_proxy=${no_proxy:-},$MIRROR_HOSTS" "NO_PROXY=${NO_PROXY:-},$MIRROR_HOSTS")
fi

if [ "$DRY_RUN" = 1 ]; then
  info "would run: ${BUN_ENV[*]:-} $BUN_CMD install"
else
  # bash 3.2 (macOS) treats an empty array under `set -u` as unbound, so expand
  # only when it has elements.
  ${BUN_ENV[@]+"${BUN_ENV[@]}"} "$BUN_CMD" install || die "bun install failed"
  ok "dependencies installed"
fi

step "Building"

for product in $PRODUCTS; do
  if [ "$product" = "tclaude" ]; then
    script="build:tclaude"
    out="dist/tclaude"
  else
    script="build"
    out="dist/topencode"
  fi
  if [ "$DRY_RUN" = 1 ]; then
    info "would run: $BUN_CMD run $script"
  else
    "$BUN_CMD" run "$script" || die "$product build failed"
    [ -f "$out" ] || die "build reported success but $out is missing"
    ok "built $out ($(du -h "$out" | cut -f1))"
  fi
done

step "Installing to $PREFIX"

run mkdir -p "$PREFIX"
for product in $PRODUCTS; do
  if [ "$DRY_RUN" = 1 ]; then
    info "would install dist/$product -> $PREFIX/$product"
    continue
  fi
  # mv(2) is atomic within a filesystem; cp directly onto a running binary is
  # not, and a running instance keeps its old inode either way.
  staged="$PREFIX/.$product.staged"
  cp "dist/$product" "$staged" || die "copy failed"
  chmod +x "$staged"
  mv -f "$staged" "$PREFIX/$product" || die "install failed"
  ok "installed $PREFIX/$product"
done

step "Environment"

case ":$PATH:" in
  *":$PREFIX:"*) ok "$PREFIX is on PATH" ;;
  *)
    warn "$PREFIX is NOT on PATH"
    info "add this to your shell rc:"
    info "  export PATH=\"$PREFIX:\$PATH\""
    ;;
esac

# topencode defaults to ~/.opencode/bin/opencode. If the real binary lives
# elsewhere, record it so the user does not have to export it by hand.
if printf '%s\n' $PRODUCTS | grep -qx topencode &&
   [ -n "$OPENCODE_PATH" ] && [ "$OPENCODE_PATH" != "$HOME/.opencode/bin/opencode" ]; then
  if [ "$SKIP_SHELL_RC" = 1 ]; then
    warn "opencode is at a non-default path; set this yourself:"
    info "  export TOPENCODE_OPENCODE_BIN=\"$OPENCODE_PATH\""
  else
    rc=""
    case "$(basename "${SHELL:-}")" in
      zsh)  rc="$HOME/.zshrc" ;;
      bash) rc="$HOME/.bashrc" ;;
    esac
    if [ -n "$rc" ]; then
      if [ -f "$rc" ] && grep -q "TOPENCODE_OPENCODE_BIN" "$rc" 2>/dev/null; then
        ok "TOPENCODE_OPENCODE_BIN already set in $(basename "$rc")"
      elif [ "$DRY_RUN" = 1 ]; then
        info "would append TOPENCODE_OPENCODE_BIN=$OPENCODE_PATH to $rc"
      else
        {
          printf '\n# topencode: path to the opencode binary\n'
          printf 'export TOPENCODE_OPENCODE_BIN="%s"\n' "$OPENCODE_PATH"
        } >> "$rc"
        ok "added TOPENCODE_OPENCODE_BIN to $(basename "$rc")"
        info "run: source $rc"
      fi
    else
      warn "unknown shell; set this yourself:"
      info "  export TOPENCODE_OPENCODE_BIN=\"$OPENCODE_PATH\""
    fi
  fi
fi

# A session started by an older build carries stale hooks and window options.
# `heal` reapplies them and clears dead panes, so a running session is repaired
# in place without being restarted.
if [ "$DRY_RUN" != 1 ] && command -v tmux >/dev/null 2>&1; then
  for product in $PRODUCTS; do
    sess="$(printf '%s' "$product" | tr a-z A-Z)_SESSION"
    sess="${!sess:-$product}"
    if tmux has-session -t "$sess" 2>/dev/null; then
      step "Repairing the running $product session"
      if "$PREFIX/$product" heal >/dev/null 2>&1; then
        ok "reapplied hooks, reset window options, cleared dead panes"
      else
        warn "could not repair automatically; run '$product heal' yourself"
      fi
    fi
  done
fi

step "Checking session health"

if [ "$DRY_RUN" = 1 ]; then
  info "would report sessions whose directory no longer exists"
else
  for product in $PRODUCTS; do
    if [ "$product" = "tclaude" ]; then
      # Claude Code's store is one JSONL per session under a slugged project
      # directory; a missing cwd shows up as the same slug naming nothing on
      # disk. There is nothing to query here, so just note it.
      continue
    fi
    # A session whose directory was deleted cannot be resumed: opencode exits
    # immediately, so the tab used to vanish on click. Report them up front.
    DB="${OPENCODE_DB_PATH:-$HOME/.local/share/opencode/opencode.db}"
    if [ -f "$DB" ] && command -v "$BUN_CMD" >/dev/null 2>&1; then
      # The path is passed via the environment because `bun -e` omits the script
      # slot from argv, so positional indices are not stable.
      # shellcheck disable=SC2016  # ${...} here is JS template syntax, not shell
      stale=$(TOPENCODE_DB="$DB" "$BUN_CMD" -e '
        const { Database } = require("bun:sqlite");
        const { existsSync } = require("node:fs");
        try {
          const db = new Database(process.env.TOPENCODE_DB, { readonly: true });
          const rows = db.query(
            "SELECT id, directory FROM session WHERE parent_id IS NULL AND time_archived IS NULL"
          ).all();
          db.close();
          const bad = rows.filter((r) => !existsSync(r.directory));
          for (const r of bad) console.log(`${r.id}\t${r.directory}`);
        } catch {}
      ' 2>/dev/null) || stale=""

      if [ -n "$stale" ]; then
        n=$(printf '%s\n' "$stale" | grep -c .)
        warn "$n session(s) reference a directory that no longer exists"
        printf '%s\n' "$stale" | while IFS="$(printf '\t')" read -r sid sdir; do
          [ -n "$sid" ] || continue
          info "$sdir"
        done
        info "These now open a tab explaining the problem instead of vanishing."
        info "To hide one permanently: topencode delete <id>"
      else
        ok "all sessions point at existing directories"
      fi
    else
      info "skipped (opencode DB not found)"
    fi
  done
fi

step "Done"
if [ "$DRY_RUN" = 1 ]; then
  info "dry run only — nothing was changed"
else
  for product in $PRODUCTS; do
    printf '  run %s%s%s to start\n' "$C_OK" "$product" "$C_OFF"
  done
fi
