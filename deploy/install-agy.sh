#!/usr/bin/env bash
# Installs or upgrades Antigravity Desk Tunnel on a Linux host, mirroring cc-desk-tunnel's install.sh UX:
#   sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/tatianapuatynakaya/cc-desk-tunnel/antigravity/deploy/install-agy.sh)"
set -euo pipefail

REPO="${AGY_DESK_TUNNEL_REPO:-tatianapuatynakaya/cc-desk-tunnel}"
BRANCH="${AGY_DESK_TUNNEL_BRANCH:-antigravity}"
TARGET="${AGY_DESK_TUNNEL_DIR:-/opt/agy-desk-tunnel}"
script_lang="${AGY_DESK_TUNNEL_LANG:-$(sed -n "s/^SCRIPT_LANG='\(.*\)'$/\1/p" "${AGY_DEPLOY_CONFIG:-$TARGET/.local/agy-docker.env}" 2>/dev/null || true)}"
case "$script_lang" in en* | EN*) english=1 ;; *) english='' ;; esac
say() { if [[ -n "$english" ]]; then printf '%s\n' "$2"; else printf '%s\n' "$1"; fi; }
fail() { say "错误：$1" "Error: $2" >&2; exit 1; }

main() {
  (($#)) || set -- setup
  [[ "$1" = init || "$1" = setup || "$1" = upgrade ]] \
    || fail "参数只接受 setup（默认）、init … 或 upgrade；其余操作请用 sudo agy-desk-tunnel。" \
      "Only setup (default), init ..., or upgrade is accepted; use sudo agy-desk-tunnel for everything else."
  [[ "$(id -u)" = 0 ]] || fail "需要 root 权限，请在命令前加 sudo。" "Needs root: put sudo before the command."
  [[ "$(uname -s)" = Linux && "$(uname -m)" =~ ^(x86_64|aarch64)$ ]] \
    || fail "目前只支持 x86_64 和 aarch64 的 Linux。" "Only Linux x86_64/aarch64 is supported."
  if [[ ! -t 0 ]] && (exec < /dev/tty) 2>/dev/null; then exec < /dev/tty; fi

  local missing=()
  for tool in git curl tar openssl sha256sum; do
    command -v "$tool" >/dev/null || missing+=("$tool")
  done
  command -v docker >/dev/null || missing+=("docker")
  docker compose version >/dev/null 2>&1 || missing+=("docker-compose-v2")
  if ((${#missing[@]})); then
    fail "缺少以下组件：${missing[*]}" "Missing required tools: ${missing[*]}"
  fi
  docker info >/dev/null 2>&1 || fail "Docker 未运行，请先启动 docker 服务。" "Docker daemon is not running."

  local self="${BASH_SOURCE[0]:-}" root=''
  if [[ -n "$self" && -f "$(dirname -- "$self")/manage-agy.sh" ]]; then
    root="$(cd -- "$(dirname -- "$self")/.." && pwd)"
  else
    if [[ -d "$TARGET/.git" ]]; then
      say "检测到已有部署目录 ${TARGET}，拉取最新代码…" "Found existing checkout at ${TARGET}, updating…"
      git -c safe.directory="$TARGET" -C "$TARGET" fetch origin "$BRANCH"
      git -c safe.directory="$TARGET" -C "$TARGET" checkout "$BRANCH"
      git -c safe.directory="$TARGET" -C "$TARGET" pull --ff-only origin "$BRANCH"
      if [[ -f "${AGY_DEPLOY_CONFIG:-$TARGET/.local/agy-docker.env}" && "$1" = setup ]]; then
        set -- upgrade
      fi
    elif [[ -e "$TARGET" && -n "$(ls -A "$TARGET" 2>/dev/null)" ]]; then
      fail "$TARGET 已存在且不是 git 目录，请换一个目录：AGY_DESK_TUNNEL_DIR=/其他路径" \
        "$TARGET exists and is not a git directory; set AGY_DESK_TUNNEL_DIR=/other/path"
    else
      say "克隆 https://github.com/${REPO}.git（分支 ${BRANCH}）到 ${TARGET}…" \
        "Cloning https://github.com/${REPO}.git (branch ${BRANCH}) into ${TARGET}…"
      git clone --branch "$BRANCH" --single-branch "https://github.com/${REPO}.git" "$TARGET"
    fi
    root="$TARGET"
  fi

  bash "$root/deploy/manage-agy.sh" "$@"
  say "日常管理命令：sudo agy-desk-tunnel status | logs | login | upgrade | help" \
    "Everyday commands: sudo agy-desk-tunnel status | logs | login | upgrade | help"
}

main "$@"
