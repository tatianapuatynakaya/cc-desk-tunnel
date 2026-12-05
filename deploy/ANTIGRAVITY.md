# Antigravity Desk Tunnel 部署说明（与原版 CC Desk Tunnel 完全一致的体验）

本分支在原版 `cc-desk-tunnel` 服务端中新增了 `PROXY_ADAPTER=antigravity` 后端，通过官方 `agy acp`（JSON-RPC）驱动会话，并复用全部现有能力：
- 现有 Windows / macOS 图形客户端与 `ccdt` **无需修改、无需重打包**，在桌面客户端新开一个连接窗口即可与原有 Claude 服务并排使用；
- 复用原有 WSS + HTTP/2 反向加密隧道、跨设备 SSH 执行通道、跨设备 SFTP 文件面板与手机 Web 工作台；
- 提供与原版 `cc-desk-tunnel` 完全对称的安装与管理命令：**`sudo agy-desk-tunnel`**。

## 1. 一键安装（Linux 服务器）

```bash
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/tatianapuatynakaya/cc-desk-tunnel/antigravity/deploy/install-agy.sh)"
```

一路回车即可（默认部署到 `/opt/agy-desk-tunnel`，数据目录 `/srv/agy-desk-tunnel`，控制端口 `8788`，与原版 `8787` 完全隔离）。装完会自动注册全局命令 `/usr/local/bin/agy-desk-tunnel` 并打印客户端要填的**服务地址、证书指纹、服务凭据**。

## 2. 登录 Antigravity 账号

```bash
sudo agy-desk-tunnel login
```

按终端提示在浏览器打开授权链接并粘贴授权码即可（凭据保存在 `/srv/agy-desk-tunnel/home`，重启/升级后持久保留）。

## 3. 连接客户端

在 Windows 或 macOS 上打开已安装的 `cc-desk-tunnel` 桌面客户端，新建一个连接窗口，填入安装汇总打印的地址、证书指纹和服务凭据。

## 4. 日常管理命令（与 `cc-desk-tunnel` 一一对应）

```bash
sudo agy-desk-tunnel status       # 查看容器运行状态
sudo agy-desk-tunnel logs         # 查看实时日志
sudo agy-desk-tunnel login        # 交互登录 Antigravity 账号
sudo agy-desk-tunnel summary      # 重新打印客户端连接信息汇总
sudo agy-desk-tunnel upgrade      # 拉取最新代码、重建镜像并替换容器
sudo agy-desk-tunnel token        # 更换服务凭据并重启
sudo agy-desk-tunnel backup       # 备份全部会话、登录态与配置
sudo agy-desk-tunnel restore FILE # 从备份还原
sudo agy-desk-tunnel help         # 查看全部子命令
```
