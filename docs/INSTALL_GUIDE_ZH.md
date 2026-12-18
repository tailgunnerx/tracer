<p align="center">
  <img src="../web/ediscovery/assets/logo-tracer-discovery.png" alt="tracer Discovery" width="240" />
</p>

<h1 align="center">Tracer eDiscovery Suite — 安装与管理指南（中文）</h1>

<p align="center">
  <strong>版本：</strong> <code>v1.0.0</code> &nbsp;·&nbsp;
  <strong>平台：</strong> Ubuntu 24.04 LTS (x86_64) &nbsp;·&nbsp;
  <strong>语言：</strong> <a href="./INSTALL_GUIDE.md">English</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_HI.md">हिन्दी (Hindi)</a> &nbsp;|&nbsp; 中文 (Chinese) &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_BN.md">বাংলা (Bengali)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_AR.md">العربية (Arabic)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_UK.md">Українська (Ukrainian)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_FR.md">Français (French)</a>
</p>

---

欢迎使用 **Tracer (`v1.0.0`)**，这是一个企业级法律运营与电子发现（eDiscovery）平台，包含三个集成的 Web 应用：

- **tracer Desk** (`desk.<your-domain>`)：案件受理、法律运营工单与 SLA 跟踪
- **tracer Discovery** (`discovery.<your-domain>`)：9 阶段 Rust 数据摄取、OCR、全文检索、文档审阅、涂黑（Redaction）与文件制作（Production）
- **tracer Drop** (`drop.<your-domain>`)：安全的客户证据上传与暂存

---

## 1. 服务器要求

| 组件 | 最低配置 | 推荐配置（生产环境） |
|---|---|---|
| **操作系统** | Ubuntu 24.04 LTS (x86_64) | Ubuntu 24.04 LTS (x86_64) |
| **CPU** | 4 vCPUs | 8+ vCPUs（用于并行 OCR 与 PST 解包） |
| **内存** | 8 GB | 16–32 GB |
| **存储** | 100 GB SSD | 500 GB+ 加密 NVMe / 块存储卷（`/data`） |
| **开放端口** | `80` (HTTP), `443` (HTTPS), `22` (SSH) | `80`, `443`, `22`（仅限管理员 IP 访问） |

---

## 2. DNS 配置（运行安装脚本前）

将三条 DNS `A` 记录指向服务器的公网 IP 地址：

- `desk.yourdomain.com` → `<SERVER_IP>`
- `discovery.yourdomain.com` → `<SERVER_IP>`
- `drop.yourdomain.com` → `<SERVER_IP>`

> **自动 HTTPS：** Tracer 使用 **Caddy** 自动为这三个域名申请并续期免费的 TLS/SSL 证书，无需手动配置或续期证书。

---

## 3. 一键安装

将 Tracer 发布包上传或克隆到 Ubuntu 服务器后，运行以下命令：

```bash
sudo DOMAIN=yourdomain.com bash scripts/install.sh
```

安装结束时，终端会打印一个一次性的**安装代码（setup code）**。您也可以通过传入以下参数跳过浏览器初始化界面：
- `ADMIN_EMAIL=admin@yourdomain.com ADMIN_PASS='ReplaceWithStrongPassword!'`（需同时设置；`ADMIN_PASS` 至少 12 个字符）—— 直接创建首位管理员账户。
- `DEMO=1` —— 改为启用演示账户。

安装脚本会自动完成以下操作：
1. 安装所有必需的处理工具（用于 Outlook PST/OST 的 `readpst`、用于压缩包的 `7z`、用于 `.msg` 的 `msgconvert`、用于 EnCase `.E01/.L01` 的 `sleuthkit`、`tesseract-ocr` 以及 `caddy`）。Tracer 启动时会检查这些程序，如有缺失会记录警告；上传前，Ingest 界面也会显示相同提示。`GET /api/system/tools` 可查看已安装的工具列表。Docker 镜像同样包含这些工具。
2. 创建隔离的 `tracer` 系统用户和 `/data` 数据目录。
3. 从 `./dist/bin` 安装预编译二进制文件（若已安装 Rust，也可通过 `cargo build --release` 编译），并启动三个后台服务（`tracer-desk`、`tracer-discovery`、`tracer-drop`）。
4. 配置加固的 HTTPS 安全响应头（HSTS、`X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`）。
5. 启用每日 **03:00 UTC** 自动备份（包括 SQLite 数据库和工单阶段附件），并在 `/data/backups/` 中保留 14 天。

---

## 4. 首次管理员登录

1. 在浏览器中打开 `https://desk.yourdomain.com`。
2. 如果您运行的是默认安装命令，请输入安装结束时打印的**安装代码**以创建首位管理员账户。如果您设置了 `ADMIN_EMAIL` 和 `ADMIN_PASS`，请直接使用该凭据登录。
3. 打开 `https://discovery.yourdomain.com`，点击 **+ New Matter Setup** 创建您的第一个案件库，或打开 **Matter Admin → Users & Permissions** 为律师、审阅员和诉讼支持人员管理账户。

---

## 5. 健康检查、备份与维护

- **查看服务状态：**
  ```bash
  sudo systemctl status tracer-desk tracer-discovery tracer-drop caddy
  ```
- **随时运行手动备份：**
  ```bash
  sudo /opt/tracer/scripts/backup_tracer.sh
  ```
- **查看实时日志：**
  ```bash
  sudo journalctl -u tracer-discovery -f
  ```
