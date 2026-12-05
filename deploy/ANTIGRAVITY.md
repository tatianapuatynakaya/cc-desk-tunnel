# Antigravity Desk Tunnel 部署说明（与原 CC Desk Tunnel 并存）

本分支在原版 `cc-desk-tunnel` 服务端中新增了 `PROXY_ADAPTER=antigravity` 后端，通过官方 `agy acp`（JSON-RPC）驱动会话，并复用全部现有能力：
- 现有 Windows / macOS 图形客户端与 `ccdt` **无需修改、无需重打包**，在桌面客户端新开一个连接窗口即可与原有 Claude 服务并排使用；
- 复用原有 WSS + HTTP/2 反向加密隧道、跨设备 SSH 执行通道、跨设备 SFTP 文件面板与手机 Web 工作台。

## 1. 在 Debian/Linux 服务器上初始化数据目录与自签证书

默认使用独立数据目录 `/var/lib/agy-desk-tunnel` 与端口 `8788`（不与现有 `8787` 冲突）：

```bash
PUBLIC_IP="<你的服务器公网 IP 或域名>"
DATA_DIR="/var/lib/agy-desk-tunnel"

sudo install -d -o 1000 -g 1000 -m 700 \
  "$DATA_DIR" "$DATA_DIR/config" "$DATA_DIR/certs" "$DATA_DIR/home" "$DATA_DIR/state" "$DATA_DIR/workspace"

# 生成 256 位随机服务凭据
TOKEN="$(openssl rand -hex 32)"

# 生成 IP/域名自签 TLS 证书（与原版完全一致）
sudo openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout "$DATA_DIR/certs/server.key" \
  -out "$DATA_DIR/certs/server.crt" \
  -subj "/CN=$PUBLIC_IP" \
  -addext "subjectAltName=IP:$PUBLIC_IP"
sudo chown 1000:1000 "$DATA_DIR/certs/server.key" "$DATA_DIR/certs/server.crt"
sudo chmod 600 "$DATA_DIR/certs/server.key"

# 写入 service.env
sudo tee "$DATA_DIR/config/service.env" >/dev/null <<EOF
PROXY_ADAPTER=antigravity
PROXY_PORT=8787
PROXY_TOKEN=$TOKEN
PROXY_DATA_DIR=/data/state
PROXY_TLS_MODE=direct
PROXY_TLS_CERT=/data/certs/server.crt
PROXY_TLS_KEY=/data/certs/server.key
PROXY_RELEASE_REPO=none
EOF
sudo chown 1000:1000 "$DATA_DIR/config/service.env"
sudo chmod 600 "$DATA_DIR/config/service.env"

# 打印客户端连接信息（服务地址、证书指纹、服务凭据）
echo "Address:     https://$PUBLIC_IP:8788"
echo "Fingerprint: $(openssl x509 -in "$DATA_DIR/certs/server.crt" -noout -fingerprint -sha256 | cut -d= -f2)"
echo "Token:       $TOKEN"
```

## 2. 构建并启动容器

在上传到服务器的仓库目录中执行：

```bash
sudo docker compose -f deploy/compose.antigravity.yml up -d --build
```

记得在防火墙 / 云安全组放行 `TCP 8788`。

## 3. 登录 Antigravity 账号

在容器中执行交互式终端登录（无浏览器，按提示打开链接并粘贴授权码即可，凭据保存在 `/data/home` 持久化）：

```bash
sudo docker compose -f deploy/compose.antigravity.yml exec -it proxy agy acp --login
```

或者使用 Gemini API Key（在 `$DATA_DIR/config/service.env` 中追加 `GEMINI_API_KEY=...`，并在 `$DATA_DIR/home/.gemini/antigravity-cli/settings.json` 写入 `{"modelProvider":"gemini"}` 后重启容器）。

## 4. 连接客户端

在 Windows 或 macOS 上打开已安装的 `cc-desk-tunnel` 桌面客户端，新建连接窗口，填入第 1 步打印的：
- **服务地址**：`https://<公网IP>:8788`
- **证书指纹**：SHA-256 指纹
- **服务凭据**：Token

连接成功后，你的多台 Windows / macOS 设备即可共用同一批 Antigravity 对话，并在文件面板中跨设备访问和互传文件。
