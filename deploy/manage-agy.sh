#!/usr/bin/env bash
set -euo pipefail
umask 077
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG="${AGY_DEPLOY_CONFIG:-$ROOT/.local/agy-docker.env}"
COMPOSE="${AGY_COMPOSE_FILE:-$ROOT/deploy/compose.antigravity.yml}"
script_lang="${AGY_DESK_TUNNEL_LANG:-$(sed -n "s/^SCRIPT_LANG='\(.*\)'$/\1/p" "$CONFIG" 2>/dev/null || true)}"
case "$script_lang" in en* | EN*) english=1 ;; *) english='' ;; esac
t() { if [[ -n "$english" ]]; then printf '%s' "$2"; else printf '%s' "$1"; fi; }
say() { t "$1" "$2"; echo; }

usage() {
  if [[ -z "$english" ]]; then
    cat <<'HELP'
用法：
  agy-desk-tunnel setup                      首次安装（交互）：逐项询问，构建镜像，启动，显示汇总
  agy-desk-tunnel init --host HOST [--mode fingerprint|certificate|nginx]
    [--data ABSOLUTE_PATH] [--control-port 8788]
    [--cert FULLCHAIN --key PRIVATE_KEY] [--url wss://DOMAIN/ws] [--token SECRET]
  agy-desk-tunnel login                      在容器内交互登录 Antigravity 账号（agy acp --login）
  agy-desk-tunnel pull|build|up|status|logs|stop|restart|uninstall|connection|summary
  agy-desk-tunnel upgrade                    拉取最新代码与预构建镜像并替换容器（保留数据与登录态）
  agy-desk-tunnel token [SECRET]             更换服务凭据（省略时随机生成）并重启
  agy-desk-tunnel backup [FILE|DIRECTORY]    把全部数据存成一个 .tar.gz
  agy-desk-tunnel restore BACKUP [--yes]     用备份替换这套部署的数据，替换前先另存
  agy-desk-tunnel certificate FULLCHAIN PRIVATE_KEY
  agy-desk-tunnel renew

需要 Docker Engine 与 Compose v2 以上、Bash、OpenSSL、curl、tar、git。
当前用户无权使用 Docker 时加 sudo。配置默认在 .local/agy-docker.env；
用 sudo 安装后，在任何目录都可用 `sudo agy-desk-tunnel 命令` 运行本脚本。
与原版 `cc-desk-tunnel` 默认使用不同端口（8788）、不同数据目录（/srv/agy-desk-tunnel）与不同容器，完全隔离并存。
HELP
    return
  fi
  cat <<'HELP'
Usage:
  agy-desk-tunnel setup                      interactive first install: asks, builds image, starts, prints summary
  agy-desk-tunnel init --host HOST [--mode fingerprint|certificate|nginx]
    [--data ABSOLUTE_PATH] [--control-port 8788]
    [--cert FULLCHAIN --key PRIVATE_KEY] [--url wss://DOMAIN/ws] [--token SECRET]
  agy-desk-tunnel login                      sign in to Antigravity inside the container (agy acp --login)
  agy-desk-tunnel build|up|status|logs|stop|restart|uninstall|connection|summary
  agy-desk-tunnel upgrade                    pull latest code, rebuild image, replace container (keeps data & login)
  agy-desk-tunnel token [SECRET]             replace the service token (random when omitted) and restart
  agy-desk-tunnel backup [FILE|DIRECTORY]    save all data in one .tar.gz
  agy-desk-tunnel restore BACKUP [--yes]     replace this deployment's data with a backup, saving it first
  agy-desk-tunnel certificate FULLCHAIN PRIVATE_KEY
  agy-desk-tunnel renew
HELP
}

fail() { say "$@" >&2; exit 1; }
valid_host() {
  [[ ${#1} -le 253 && "$1" =~ ^[A-Za-z0-9_]([A-Za-z0-9_-]*[A-Za-z0-9_])?(\.[A-Za-z0-9_]([A-Za-z0-9_-]*[A-Za-z0-9_])?)*$ ]]
}
host_of() {
  local host="${1//[[:space:]]/}"
  host="${host#*://}"; host="${host%%/*}"; host="${host%:[0-9]*}"; host="${host%.}"
  printf '%s' "${host,,}"
}
valid_port() { [[ "$1" =~ ^[0-9]+$ ]] && ((10#$1 >= 1024 && 10#$1 <= 65535)); }
safe_value() { [[ "$1" != *"'"* && "$1" != *$'\n'* && "$1" != *$'\r'* && "$1" != *'$'* && "$1" != *'`'* ]]; }
write_var() { safe_value "$2" || fail "$1 含有不支持的字符" "Unsupported characters in $1"; printf "%s='%s'\n" "$1" "$2"; }
save_var() {
  local temp
  temp="$(mktemp "$CONFIG.XXXXXX")"
  { grep -v "^$1=" "$CONFIG" || true; write_var "$1" "$2"; } > "$temp"
  mv -- "$temp" "$CONFIG"
}
dc() {
  local override="$ROOT/.local/compose.override.yml"
  if [[ -f "$override" ]]; then
    docker compose --env-file "$CONFIG" -p "$PROJECT_NAME" -f "$COMPOSE" -f "$override" "$@"
  else
    docker compose --env-file "$CONFIG" -p "$PROJECT_NAME" -f "$COMPOSE" "$@"
  fi
}
load() {
  [[ -f "$CONFIG" ]] || fail "没有部署配置，请先执行 init 或 setup。" "Run init or setup first."
  # shellcheck disable=SC1090
  source "$CONFIG"
  [[ "$DATA_DIR" = /* && -f "$DATA_DIR/.agy-desk-tunnel-data" ]] || fail "数据目录无效：不是本项目管理的目录。" "Invalid managed data directory."
  DATA_DIR="$(realpath -- "$DATA_DIR")"
  [[ -z "${AGY_DESK_TUNNEL_LANG:-}" || "${SCRIPT_LANG:-}" = "$(t zh en)" ]] || save_var SCRIPT_LANG "$(t zh en)"
}
cert_pair() {
  [[ -f "$1" && -f "$2" ]] || fail "找不到证书或私钥文件。" "Certificate or key file not found."
  openssl x509 -in "$1" -noout -checkend 86400 >/dev/null || fail "证书一天之内就会过期。" "Certificate expires within one day."
  local public private
  public="$(openssl x509 -in "$1" -pubkey -noout | openssl pkey -pubin -outform DER | sha256sum)"
  private="$(openssl pkey -in "$2" -pubout -outform DER | sha256sum)"
  [[ "$public" = "$private" ]] || fail "证书和私钥不匹配。" "Certificate and private key do not match."
}
cert_name() {
  local output
  if [[ "$2" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    output="$(openssl x509 -in "$1" -noout -checkip "$2")"
  else
    output="$(openssl x509 -in "$1" -noout -checkhost "$2")"
  fi
  [[ "$output" != *"NOT"* ]] || fail "证书与 $2 不符。" "Certificate does not match $2."
}
make_cert() {
  local name="$1" prefix="$2" days="$3" ca="$4"
  openssl req -x509 -newkey rsa:3072 -sha256 -nodes -days "$days" \
    -subj "/CN=$name" -addext "subjectAltName=DNS:$name" \
    -addext "basicConstraints=critical,CA:$ca" \
    -keyout "$prefix.key" -out "$prefix.crt" >/dev/null 2>&1
}
wait_healthy() {
  local id state
  id="$(dc ps -q proxy)"
  [[ -n "$id" ]] || fail "容器没有启动。" "Container did not start."
  for _ in {1..60}; do
    state="$(docker inspect --format '{{.State.Health.Status}}' "$id")"
    [[ "$state" = healthy ]] && return
    [[ "$(docker inspect --format '{{.State.Running}}' "$id")" = true ]] || break
    sleep 2
  done
  fail "服务没有正常运行。请执行 sudo $(self) logs 查看日志；凭据不会自动显示。" \
    "Service is not healthy. Run sudo $(self) logs; credentials are not printed automatically."
}
version_of() { sed -n 's/^ *"version": "\([0-9.]*\)",\{0,1\}$/\1/p' "$ROOT/apps/desktop/package.json" 2>/dev/null | head -n 1; }
save_image() { save_var PROXY_IMAGE "$1"; PROXY_IMAGE="$1"; }
build_image() {
  local web="$ROOT/apps/server/web/index.html" commit
  if [[ -f "$web" && -d "$ROOT/.git" ]] && command -v git >/dev/null; then
    commit="$(git -c safe.directory="$ROOT" -C "$ROOT" log -1 --format=%ct 2>/dev/null || echo 0)"
    if ((commit > $(stat -c %Y "$web"))); then rm -rf -- "$ROOT/apps/server/web" "$ROOT/apps/server/help"; fi
  fi
  PROXY_IMAGE=agy-desk-tunnel:local dc build --pull
  save_image agy-desk-tunnel:local
}
pull_image() {
  local version image
  version="$(version_of)"
  image="${AGY_DESK_TUNNEL_IMAGE:-ghcr.io/tatianapuatynakaya/agy-desk-tunnel}:${version:-latest}"
  say "拉取预构建镜像 ${image}…" "Pulling prebuilt image ${image}…"
  docker pull "$image" || return 1
  save_image "$image"
}
prepare_image() {
  case "${AGY_DESK_TUNNEL_BUILD:-auto}" in
    1) build_image ;;
    0) pull_image || fail "拉取预构建镜像失败（AGY_DESK_TUNNEL_BUILD=0 禁止本机构建）。" "Failed to pull prebuilt image." ;;
    *) pull_image || {
         say "未能拉取预构建镜像，改为本机构建…" "Could not pull prebuilt image; falling back to local build…" >&2
         build_image
       } ;;
  esac
}

COMMAND_LINK="${AGY_DESK_TUNNEL_COMMAND:-/usr/local/bin/agy-desk-tunnel}"
self() {
  if grep -qF "'$ROOT/deploy/manage-agy.sh'" "$COMMAND_LINK" 2>/dev/null; then echo agy-desk-tunnel; else echo "bash $ROOT/deploy/manage-agy.sh"; fi
}
link_command() {
  [[ "$(id -u)" = 0 && -z "${AGY_DEPLOY_CONFIG:-}" ]] && safe_value "$ROOT" || return 0
  { printf '#!/usr/bin/env bash\n# Antigravity Desk Tunnel management; written by the deploy/manage-agy.sh it runs.\n'
    printf "exec bash '%s/deploy/manage-agy.sh' \"\$@\"\n" "$ROOT"; } > "$COMMAND_LINK.new" \
    && chmod 755 "$COMMAND_LINK.new" && mv -- "$COMMAND_LINK.new" "$COMMAND_LINK" \
    || say "无法写入 ${COMMAND_LINK}，请改用 $ROOT/deploy/manage-agy.sh。" "Could not write $COMMAND_LINK; run $ROOT/deploy/manage-agy.sh instead." >&2
}
running() { [[ -n "$(dc ps --status running -q proxy)" ]]; }
ask() {
  local prompt="$1" default="${2:-}" answer
  read -r -p "$prompt${default:+ [$default]}: " answer
  printf '%s' "${answer:-$default}"
}

summary() {
  local id fingerprint port state
  fingerprint="$(t "留空（按 CA 与域名校验）" "leave empty (checked against the CA and the domain)")"
  [[ "$MODE" != fingerprint ]] \
    || fingerprint="$(openssl x509 -in "$DATA_DIR/tls/control.crt" -noout -fingerprint -sha256 | cut -d= -f2)"
  port="$CONTROL_PORT/TCP"
  [[ "$MODE" != nginx ]] || port="$(t "nginx 的 443/TCP" "nginx’s 443/TCP")"
  id="$(dc ps -q proxy 2>/dev/null || true)"
  state="$([[ -n "$id" ]] && docker inspect --format '{{.State.Health.Status}}' "$id" || t 未启动 "not started")"
  echo
  say "============= Antigravity Desk Tunnel 部署汇总 =============" \
    "========= Antigravity Desk Tunnel deployment summary ========="
  say "客户端填写（直接使用现有 cc-desk-tunnel 客户端新开窗口连接）" \
    "For the client (open a new window in your existing cc-desk-tunnel client)"
  say "  服务地址   $CONNECTION_URL" "  Service address                  $CONNECTION_URL"
  say "  证书指纹   $fingerprint" "  Service certificate fingerprint  $fingerprint"
  say "  服务凭据   $(sed -n "s/^PROXY_TOKEN='\(.*\)'$/\1/p" "$DATA_DIR/config/service.env")" \
    "  Service token                    $(sed -n "s/^PROXY_TOKEN='\(.*\)'$/\1/p" "$DATA_DIR/config/service.env")"
  say "服务器" "Server"
  say "  入口模式   $MODE" "  Entry mode                       $MODE"
  say "  需放行端口 $port" "  Port to open                     $port"
  say "  数据目录   $DATA_DIR" "  Data directory                   $DATA_DIR"
  say "  部署配置   $CONFIG" "  Deployment configuration         $CONFIG"
  say "  容器状态   $state" "  Container status                 $state"
  say "下一步" "Next"
  say "  1. 防火墙放行上面的“需放行端口”（默认 8788/TCP）。" \
    "  1. Open the port above in your firewall (default 8788/TCP)."
  say "  2. 执行 sudo $(self) login 完成 Antigravity 账号登录（无浏览器粘贴授权码）。" \
    "  2. Run sudo $(self) login to sign in to Antigravity."
  say "  3. 在 Windows / macOS 的 cc-desk-tunnel 客户端新建连接窗口，填入上面的地址、指纹和凭据。" \
    "  3. Open a new window in your Windows/macOS cc-desk-tunnel client with the address, fingerprint, and token above."
  say "  日常管理：sudo $(self) status | logs | login | upgrade | help" \
    "  Everyday commands: sudo $(self) status | logs | login | upgrade | help"
  say "以上凭据等同于服务器与所有在线电脑的控制权，请勿外传。" \
    "The token above grants full control of this server and connected computers; keep it private."
  say "============================================================" \
    "=============================================================="
}

NOTE=agy-desk-tunnel-backup.txt
backup_name() {
  local host
  host="$(hostname 2>/dev/null || true)"; host="${host%%.*}"; host="${host//[^A-Za-z0-9_-]/-}"
  printf 'agy-desk-tunnel-backup-%s-%s%s.tar.gz' "${host:-server}" "$(date +%Y%m%d-%H%M%S)" "${1:-}"
}
make_backup() {
  local note
  note="$(mktemp -d)"
  printf 'Antigravity Desk Tunnel 服务端备份\nversion=%s\ncreated=%s\nhost=%s\nmode=%s\nurl=%s\n' "$(version_of)" \
    "$(date '+%Y-%m-%d %H:%M:%S %z')" "$(hostname 2>/dev/null || true)" "$MODE" "$CONNECTION_URL" > "$note/$NOTE"
  if ! tar --exclude=./state/connections --exclude=./state/devices --exclude=./state/backups --exclude=./home/.cache \
    --exclude=./.restore --exclude=./.replaced -czf "$1.partial" -C "$note" "$NOTE" -C "$DATA_DIR" .; then
    rm -rf -- "$note" "$1.partial"
    return 1
  fi
  rm -rf -- "$note"
  chmod 600 "$1.partial"
  mv -- "$1.partial" "$1"
}

command="${1:-help}"
shift || true
case "$command" in
  help|--help|-h) usage; exit ;;
  setup)
    if [[ -f "$CONFIG" ]]; then
      say "已有部署配置（${CONFIG}），跳过问答，构建镜像并启动。" \
        "Found the deployment configuration (${CONFIG}); skipping questions, building image and starting."
    else
      [[ -t 0 ]] || fail "setup 需要交互式终端；脚本里请用带参数的 init。" "setup needs an interactive terminal; use init with options in scripts."
      say "Antigravity Desk Tunnel 首次安装。直接回车使用方括号内的默认值。" "First install of Antigravity Desk Tunnel. Press Enter to take defaults."
      detected="$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
      [[ "$detected" =~ ^[0-9.]+$ ]] || detected="$(hostname -I 2>/dev/null | awk '{print $1}')"
      while :; do
        host="$(host_of "$(ask "$(t "客户端能访问到的公网 IP 或域名" "Public IP or domain name reachable by clients")" "$detected")")"
        valid_host "$host" && break
        say "“${host}”不是有效的 IPv4 地址或域名。" "“${host}” is not a valid IPv4 address or domain name." >&2
      done
      say "入口方式：1) 自签证书 + 指纹（无域名时用）  2) 已有域名证书  3) 已有 nginx 反代" \
        "Entry mode: 1) self-signed certificate + fingerprint  2) existing domain certificate  3) existing nginx reverse proxy"
      while :; do
        case "$(ask "$(t "选择 1 / 2 / 3" "Choose 1 / 2 / 3")" 1)" in
          1) mode=fingerprint ;; 2) mode=certificate ;; 3) mode=nginx ;; *) say "请输入 1、2 或 3。" "Enter 1, 2 or 3." >&2; continue ;;
        esac
        break
      done
      options=(--host "$host" --mode "$mode")
      if [[ "$mode" = certificate ]]; then
        while :; do
          cert="$(ask "$(t "证书链文件 fullchain.pem 的路径" "Path of fullchain.pem")")"
          key="$(ask "$(t "私钥文件 privkey.pem 的路径" "Path of privkey.pem")")"
          (cert_pair "$cert" "$key" && cert_name "$cert" "$host") && break
          say "请重新填写证书和私钥。" "Enter certificate and key again." >&2
        done
        options+=(--cert "$cert" --key "$key")
      fi
      if [[ "$mode" = nginx ]]; then
        while :; do
          url="$(ask "$(t "客户端使用的 WSS 地址" "WSS address for the client")" "wss://$host/ws")"
          [[ "$url" =~ ^wss://[^/@?#]+/ws$ ]] && break
          say "WSS 地址应写成 wss://域名/ws。" "Write the WSS address as wss://DOMAIN/ws." >&2
        done
        options+=(--url "$url")
      fi
      while :; do
        port="$(ask "$(t "控制端口（避开原版 8787）" "Control port (avoid 8787 used by cc-desk-tunnel)")" 8788)"
        valid_port "$port" && break
        say "端口应在 1024 到 65535 之间。" "The port must be between 1024 and 65535." >&2
      done
      options+=(--control-port "$port")
      default_data="${HOME}/.local/share/agy-desk-tunnel-container"
      [[ "$(id -u)" != 0 ]] || default_data=/srv/agy-desk-tunnel
      while :; do
        data="$(ask "$(t "数据目录（新建，存放账号、会话与证书）" "Data directory (new; holds account, sessions, certificates)")" "$default_data")"
        [[ "$data" = /* && "$data" != / && "$(realpath -m -- "$data")" != "$(realpath -- "$HOME")" ]] && safe_value "$data" \
          || { say "请填写专用的绝对路径，例如 ${default_data}。" "Enter a dedicated absolute path such as ${default_data}." >&2; continue; }
        [[ ! -e "$data" ]] && break
        say "$data 已存在，请换一个新路径。" "$data already exists; choose a new path." >&2
      done
      options+=(--data "$data")
      while :; do
        token="$(ask "$(t "服务凭据（至少 24 位；留空自动生成）" "Service token (24+ chars; empty to generate)")")"
        [[ -z "$token" || "$token" =~ ^[A-Za-z0-9._~+/=-]{24,512}$ ]] && break
        say "凭据需要 24 到 512 位，只用字母、数字和 . _ ~ + / = -。" "Token must be 24..512 chars." >&2
      done
      [[ -z "$token" ]] || options+=(--token "$token")
      bash "${BASH_SOURCE[0]}" init "${options[@]}"
    fi
    load
    link_command
    prepare_image
    dc up -d --no-build
    wait_healthy
    summary
    exit ;;
  init)
    HOST='' MODE=fingerprint DATA_DIR="${HOME}/.local/share/agy-desk-tunnel-container"
    [[ "$(id -u)" != 0 ]] || DATA_DIR=/srv/agy-desk-tunnel
    CONTROL_PORT=8788 CERT='' KEY='' URL='' TOKEN=''
    while (($#)); do
      [[ $# -ge 2 ]] || fail "$1 缺少值。" "Missing value for $1"
      case "$1" in
        --host) HOST="$2" ;; --mode) MODE="$2" ;; --data) DATA_DIR="$2" ;;
        --control-port) CONTROL_PORT="$2" ;;
        --cert) CERT="$2" ;; --key) KEY="$2" ;; --url) URL="$2" ;; --token) TOKEN="$2" ;;
        *) fail "未知选项：$1" "Unknown option: $1" ;;
      esac
      shift 2
    done
    valid_host "$HOST" || fail "--host 需要客户端能访问到的 IPv4 地址或域名。" "--host needs a reachable IPv4 or domain."
    [[ "$MODE" =~ ^(fingerprint|certificate|nginx)$ ]] || fail "--mode 只能是 fingerprint、certificate 或 nginx。" "Invalid mode."
    valid_port "$CONTROL_PORT" || fail "端口应在 1024 到 65535 之间。" "Port must be 1024..65535."
    [[ "$DATA_DIR" = /* && "$DATA_DIR" != / && "$DATA_DIR" != "$HOME" ]] \
      || fail "数据目录请用专用的绝对路径。" "Choose an absolute dedicated data directory."
    DATA_DIR="$(realpath -m -- "$DATA_DIR")"
    [[ "$DATA_DIR" != / && "$DATA_DIR" != "$(realpath -- "$HOME")" ]] || fail "数据目录请用专用的目录。" "Choose a dedicated data directory."
    [[ ! -e "$CONFIG" ]] || fail "部署配置已存在；请用 upgrade，或用另一个 AGY_DEPLOY_CONFIG。" "Configuration already exists."
    safe_value "$DATA_DIR" || fail "数据路径含有不支持的字符。" "Unsupported data path."
    [[ "$(id -u)" = 0 || "$(id -u)" = 1000 ]] || fail "请用 sudo 执行 init：容器数据需要属于 uid 1000。" "Run init with sudo."
    [[ ! -e "$DATA_DIR" ]] || fail "数据目录已存在，不会覆盖它。" "Data directory already exists."
    command -v docker >/dev/null && docker compose version >/dev/null || fail "请先安装 Docker Engine 和 Compose。" "Install Docker and Compose first."
    command -v openssl >/dev/null || fail "请先安装 OpenSSL。" "Install OpenSSL first."
    if [[ "$MODE" = certificate ]]; then
      [[ -n "$CERT" && -n "$KEY" ]] || fail "需要 --cert 和 --key。" "--cert and --key required."
      cert_pair "$CERT" "$KEY"
      cert_name "$CERT" "$HOST"
    fi
    CONTROL_BIND=0.0.0.0
    [[ "$MODE" != nginx ]] || CONTROL_BIND=127.0.0.1
    URL="${URL:-wss://$HOST:$CONTROL_PORT/ws}"
    if [[ "$MODE" = nginx && "$URL" = "wss://$HOST:$CONTROL_PORT/ws" ]]; then URL="wss://$HOST/ws"; fi
    [[ "$URL" =~ ^wss://[^/@?#]+/ws$ ]] || fail "--url 应为 wss://…/ws 形式的地址。" "--url must be a WSS /ws address."
    mkdir -p "$DATA_DIR"/{config,tls,home,state,workspace} "$(dirname -- "$CONFIG")"
    touch "$DATA_DIR/.agy-desk-tunnel-data"
    CERT_NAME=agy-desk-tunnel.local
    if [[ "$MODE" = fingerprint ]]; then
      make_cert "$CERT_NAME" "$DATA_DIR/tls/control" 365 FALSE
    elif [[ "$MODE" = certificate ]]; then
      cp -- "$CERT" "$DATA_DIR/tls/control.crt"
      cp -- "$KEY" "$DATA_DIR/tls/control.key"
      CERT_NAME="$HOST"
    fi
    [[ -n "$TOKEN" ]] || TOKEN="$(openssl rand -hex 32)"
    [[ "$TOKEN" =~ ^[A-Za-z0-9._~+/=-]{24,512}$ ]] || fail "--token 需要 24 到 512 位。" "--token needs 24..512 chars."
    {
      write_var PROXY_ADAPTER antigravity
      write_var PROXY_TOKEN "$TOKEN"
      write_var PROXY_HOST 0.0.0.0
      write_var PROXY_PORT 8787
      write_var PROXY_TLS_MODE "$([[ "$MODE" = nginx ]] && echo reverse-proxy || echo direct)"
      write_var PROXY_TLS_CERT /data/tls/control.crt
      write_var PROXY_TLS_KEY /data/tls/control.key
      write_var PROXY_CERT_NAME "$CERT_NAME"
      write_var PROXY_DATA_DIR /data/state
      write_var PROXY_RELEASE_REPO "${AGY_DESK_TUNNEL_REPO:-tatianapuatynakaya/cc-desk-tunnel}"
    } > "$DATA_DIR/config/service.env"
    PROJECT_NAME="agy-desk-tunnel-$(openssl rand -hex 4)"
    {
      write_var PROJECT_NAME "$PROJECT_NAME"
      write_var DATA_DIR "$DATA_DIR"
      write_var CONTROL_BIND "$CONTROL_BIND"
      write_var CONTROL_PORT "$CONTROL_PORT"
      write_var MODE "$MODE"
      write_var CONNECTION_URL "$URL"
      write_var PROXY_IMAGE agy-desk-tunnel:local
      [[ -z "${AGY_DESK_TUNNEL_LANG:-}" ]] || write_var SCRIPT_LANG "$(t zh en)"
    } > "$CONFIG"
    if [[ "$(id -u)" = 0 ]]; then
      chown -R 1000:1000 "$DATA_DIR"
    fi
    link_command
    say "已初始化。下一步执行 sudo $(self) up（会自动构建镜像），然后执行 sudo $(self) login 登录 Antigravity。" \
      "Initialized. Run sudo $(self) up, then sudo $(self) login."
    exit ;;
esac

load
case "$command" in
  build) build_image ;;
  pull) pull_image ;;
  up)
    docker image inspect "$PROXY_IMAGE" >/dev/null 2>&1 || prepare_image
    dc up -d --no-build; wait_healthy ;;
  login)
    running || fail "容器未运行，请先执行 sudo $(self) up。" "Container is not running; run sudo $(self) up first."
    dc exec -it proxy agy acp --login ;;
  status) dc ps ;;
  logs) dc logs --tail=100 -f ;;
  stop) dc stop ;;
  restart) dc restart; wait_healthy ;;
  upgrade)
    if [[ -d "$ROOT/.git" ]] && command -v git >/dev/null; then
      say "拉取最新代码…" "Pulling latest source…"
      (umask 022 && git -c safe.directory="$ROOT" -C "$ROOT" pull --ff-only) || say "未能自动 fast-forward，继续使用本地代码构建。" "Could not fast-forward; building current checkout." >&2
      chmod -R a+rX "$ROOT/apps" "$ROOT/packages" "$ROOT/deploy" "$ROOT/scripts" 2>/dev/null || true
    fi
    say "程序版本 $(version_of)。" "Program version $(version_of)."
    link_command
    previous="$PROXY_IMAGE"
    prepare_image
    dc up -d --no-build; wait_healthy
    if [[ "$previous" != "$PROXY_IMAGE" && "$previous" =~ ^(ghcr\.io/.+/agy-desk-tunnel:.+|agy-desk-tunnel:local)$ ]] \
      && [[ "$(docker image inspect -f '{{.Id}}' "$previous" 2>/dev/null)" != "$(docker image inspect -f '{{.Id}}' "$PROXY_IMAGE" 2>/dev/null)" ]] \
      && docker image rm "$previous" >/dev/null 2>&1; then
      say "已删除替换下来的旧镜像 ${previous}。" "Removed replaced image ${previous}."
    fi
    summary ;;
  summary) summary ;;
  token)
    [[ $# -le 1 ]] || fail "最多指定一个凭据。" "Specify at most one token."
    TOKEN="${1:-$(openssl rand -hex 32)}"
    [[ "$TOKEN" =~ ^[A-Za-z0-9._~+/=-]{24,512}$ ]] || fail "凭据需要 24 到 512 位。" "Token needs 24..512 chars."
    temp="$(mktemp "$DATA_DIR/config/service.env.XXXXXX")"
    { grep -v '^PROXY_TOKEN=' "$DATA_DIR/config/service.env"; write_var PROXY_TOKEN "$TOKEN"; } > "$temp"
    chmod 600 "$temp"
    [[ "$(id -u)" != 0 ]] || chown 1000:1000 "$temp"
    mv -- "$temp" "$DATA_DIR/config/service.env"
    if running; then dc restart; wait_healthy; fi
    summary ;;
  uninstall)
    dc down --remove-orphans
    if grep -qF "'$ROOT/deploy/manage-agy.sh'" "$COMMAND_LINK" 2>/dev/null; then rm -f -- "$COMMAND_LINK"; fi
    say "已删除容器和网络。数据和配置保留在 $DATA_DIR" "Removed containers/network. Data retained: $DATA_DIR" ;;
  connection)
    say "服务地址：$CONNECTION_URL" "URL: $CONNECTION_URL"
    if [[ "$MODE" = fingerprint ]]; then
      openssl x509 -in "$DATA_DIR/tls/control.crt" -noout -fingerprint -sha256
    else
      say "证书指纹：留空，按 CA 与域名校验。" "Certificate fingerprint: leave empty."
    fi
    grep '^PROXY_TOKEN=' "$DATA_DIR/config/service.env" ;;
  backup)
    [[ $# -le 1 ]] || fail "最多指定一个文件或目录。" "Specify at most one file or directory."
    archive="${1:-.}"
    [[ ! -d "$archive" ]] || archive="$archive/$(backup_name)"
    archive="$(realpath -m -- "$archive")"
    [[ ! -e "$archive" ]] || fail "$archive 已存在。" "$archive already exists."
    [[ -d "$(dirname -- "$archive")" ]] || fail "没有目录 $(dirname -- "$archive")。" "No directory $(dirname -- "$archive")."
    [[ "$archive" != "$DATA_DIR/"* ]] || fail "备份必须放在数据目录之外。" "Backup must be outside the data directory."
    was_running=false; running && was_running=true
    trap 'if $was_running; then dc start >/dev/null; fi' EXIT
    say "备份期间服务暂停…" "Pausing service for backup…"
    dc stop
    make_backup "$archive" || fail "备份失败。" "Backup failed."
    say "备份完成：${archive}（$(du -h -- "$archive" | cut -f1)）" "Backed up: ${archive} ($(du -h -- "$archive" | cut -f1))" ;;
  restore)
    yes=false archive=''
    for argument; do
      case "$argument" in
        --yes|-y) yes=true ;;
        *) [[ -z "$archive" ]] || fail "只能指定一个备份。" "Specify one backup."; archive="$argument" ;;
      esac
    done
    [[ -n "$archive" && -f "$archive" ]] || fail "请指定备份文件。" "Specify the backup file."
    archive="$(realpath -- "$archive")"
    [[ "$archive" != "$DATA_DIR/"* ]] || fail "请先把备份移出数据目录。" "Move backup outside data directory first."
    listing="$(mktemp)"
    trap 'rm -f -- "$listing"' EXIT
    tar -tzf "$archive" > "$listing" 2>/dev/null || fail "无法读取备份。" "Cannot read backup."
    grep -Fxq './.agy-desk-tunnel-data' "$listing" && grep -Fxq './config/service.env' "$listing" \
      || fail "这不是 Antigravity Desk Tunnel 的备份。" "Not an Antigravity Desk Tunnel backup."
    if grep -E '(^/|(^|/)\.\.(/|$))' "$listing" >/dev/null; then fail "备份内含不安全的路径。" "Unsafe archive paths."; fi
    safety="$(dirname -- "$archive")/$(backup_name -before-restore)"
    if ! $yes; then
      [[ -t 0 ]] || fail "没有交互终端，请加 --yes。" "Add --yes without a terminal."
      read -r -p "$(t "确认覆盖 $DATA_DIR 请输入 yes: " "Type yes to overwrite $DATA_DIR: ")" answer
      [[ "$answer" = yes ]] || { say "已取消。" "Cancelled."; exit 0; }
    fi
    was_running=false; running && was_running=true
    dc stop
    if ! make_backup "$safety"; then
      if $was_running; then dc start >/dev/null; fi
      fail "无法另存现有数据，未还原。" "Could not save current data."
    fi
    stage="$DATA_DIR/.restore" old="$DATA_DIR/.replaced"
    rm -rf -- "$stage" "$old"
    mkdir -- "$stage" "$old"
    if ! tar -xzf "$archive" -C "$stage" --no-same-owner; then
      rm -rf -- "$stage" "$old"
      if $was_running; then dc start >/dev/null; fi
      fail "解包失败，数据保持原样。" "Unpack failed."
    fi
    rm -f -- "$stage/$NOTE"
    for entry in "$DATA_DIR"/* "$DATA_DIR"/.[!.]* "$DATA_DIR"/..?*; do
      [[ -e "$entry" || -L "$entry" ]] && [[ "$entry" != "$stage" && "$entry" != "$old" ]] || continue
      mv -- "$entry" "$old/"
    done
    for entry in "$stage"/* "$stage"/.[!.]* "$stage"/..?*; do
      [[ -e "$entry" || -L "$entry" ]] || continue
      mv -- "$entry" "$DATA_DIR/"
    done
    rm -rf -- "$stage" "$old"
    chmod 700 "$DATA_DIR"
    [[ "$(id -u)" != 0 ]] || chown -R 1000:1000 "$DATA_DIR"
    say "已还原（原数据另存于 ${safety}）。" "Restored (previous data saved to ${safety})."
    docker image inspect "$PROXY_IMAGE" >/dev/null 2>&1 || prepare_image
    dc up -d --no-build; wait_healthy
    summary ;;
  certificate|renew)
    [[ "$MODE" != nginx ]] || fail "前端证书由 nginx 管理和续期。" "nginx owns the certificate."
    temp="$(mktemp -d)"
    trap 'rm -rf -- "$temp"' EXIT
    if [[ "$command" = renew ]]; then
      [[ "$MODE" = fingerprint ]] || fail "CA 签发的证书请用 certificate FULLCHAIN KEY 更换。" "Use certificate FULLCHAIN KEY."
      make_cert agy-desk-tunnel.local "$temp/control" 365 FALSE
    else
      [[ $# = 2 ]] || fail "请指定证书和私钥。" "Specify certificate and key."
      cert_pair "$1" "$2"
      if [[ "$MODE" = certificate ]]; then
        name="$(sed -n "s/^PROXY_CERT_NAME='\(.*\)'$/\1/p" "$DATA_DIR/config/service.env")"
        cert_name "$1" "$name"
      fi
      cp -- "$1" "$temp/control.crt"; cp -- "$2" "$temp/control.key"
    fi
    was_running=false; running && was_running=true
    dc stop
    install -m 600 "$temp/control.crt" "$DATA_DIR/tls/control.crt"
    install -m 600 "$temp/control.key" "$DATA_DIR/tls/control.key"
    [[ "$(id -u)" != 0 ]] || chown 1000:1000 "$DATA_DIR"/tls/control.{crt,key}
    if $was_running; then dc start; wait_healthy; fi
    say "前端证书已更换。指纹模式下客户端需改填新指纹。" "Certificate replaced." ;;
  *) usage; fail "未知命令：$command" "Unknown command: $command" ;;
esac
