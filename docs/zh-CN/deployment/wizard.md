# 光构网页安装向导

适用于一台新的 Ubuntu 或 Debian 服务器。建议 Ubuntu 22.04、24.04 或 Debian 12、13，至少 4 GB 内存和 15 GB 可用磁盘。需要 SSH 和 root 或 sudo 权限。安装包内含源码以及已构建的前台和管理端页面，首次安装仍需联网。

| 网页选项 | 原生安装（默认） | Docker 安装 |
| --- | --- | --- |
| 适用场景 | 单机体验和小规模使用 | 需要独立 MySQL 和 Redis 的单机部署 |
| 运行方式 | systemd 管理后端和前台网关 | Compose 管理前后台、数据库、缓存 |
| 数据 | 本机 SQLite 和作品目录 | MySQL、Redis 和作品数据卷 |
| 主机要求 | x86_64 或 ARM64，systemd ≥ 249，apt | Docker Engine、Compose 和 Buildx，缺少 Docker 时可自动安装 |
| 网站入口 | 内置 Go 网关，可选自动 HTTPS | Nginx，域名模式增加 Caddy |

原生安装无需 Docker、Node.js、MySQL、Redis 或独立的 Nginx。安装器从系统源安装编译工具，下载并校验 Go 稳定版和两份分词文件，再用临时工具链编译服务。请确保能访问 go.dev、Go 模块源和 openaipublic.blob.core.windows.net。原生模式不会替换已有 Go 工具链，分词文件校验失败时停止，不会自动切换为估算计费。

## 1. 运行安装包

将 `gouo-install.sh` 放到电脑的当前目录。将下面的 `user@SERVER` 换成服务器 SSH 用户名和地址。可先在 Windows PowerShell 用 `Get-FileHash .\gouo-install.sh` 与随附的 SHA-256 文件核对。

```powershell
scp .\gouo-install.sh user@SERVER:gouo-install.sh
ssh -t -o ExitOnForwardFailure=yes -L 18760:127.0.0.1:18760 -L 13000:127.0.0.1:3000 -L 18080:127.0.0.1:8080 user@SERVER "sudo bash gouo-install.sh"
```

若直接登录 root 且系统未装 sudo，把引号中的命令改为 `bash gouo-install.sh`。自定义 SSH 端口时，给 scp 添加 `-P 端口`，给 ssh 添加 `-p 端口`。如从源码启动，原生模式需先按第 4 节构建前台和管理端。仓库根目录可执行 `sudo bash deploy.sh`，按终端提示另开 SSH 转发。

复制终端中以 `http://127.0.0.1:18760/#` 开头的完整链接，在自己电脑的浏览器中打开。链接包含临时凭据，请勿转发或截图。保持 SSH 会话开启。安装向导只监听服务器本机，未开始安装时 30 分钟后退出。无需开放 18760、3000、8080、3306 或 6379 公网端口。

## 2. 在网页完成安装

1. **环境检测**。默认选择原生安装，可切换 Docker。检测项随选择变化。若缺少 Python 3，启动器先通过 apt 安装。仅当选择 Docker 模式且未安装 Docker 时，点击开始安装后才会添加 Docker 官方 apt 源并安装 Engine、Buildx、Compose，启用 Docker 服务。已有冲突软件时会提示手动处理。
2. **站点配置**。公开访问需把完整域名的 A 记录及存在的 AAAA 记录指向服务器，确保 TCP 80、443 端口空闲且外网可达。原生网关或 Caddy 将自动向证书颁发机构申请和续期证书，请确认你有权为该域名申请证书并接受相关服务条款。已有其他网关或暂不公开时选择“仅本机访问”，只使用 SSH 转发测试。两种模式会生成不同的 Cookie 设置。
3. **管理员**。自定义账号与 16–20 位密码，可随机生成。先保存到密码管理器。向导使用独立的初始化文件，首次数据库初始化并通过本机检查后清空该文件。手动部署首次连接空库时，随机密码写入后端工作目录的 `.gouo-initial-password`，登录改密后删除该文件。
4. **安装服务**。原生模式会编译服务，创建 SQLite 数据库，清空初始密码文件并再次启动后端。Docker 模式会构建镜像并初始化 MySQL 和 Redis。安装后检查网页、状态接口、管理员记录与作品目录。域名模式还会从本机校验域名证书和反向代理。仍需从公网确认 DNS 和网络连通性。
5. **完成安装**。打开站点和 [管理后台](http://127.0.0.1:13000/panel)，仅本机模式的前台在 [本地转发地址](http://127.0.0.1:18080)。两边建议用不同浏览器配置文件，避免同一主机名的 Cookie 相互影响。向导两分钟后退出。重新连接可运行以下命令。

```powershell
ssh -N -L 13000:127.0.0.1:3000 -L 18080:127.0.0.1:8080 user@SERVER
```

首次安装会将“设置 → 系统设置”中的服务器地址初始化为 `https://你的域名`，仅本机模式使用 `http://127.0.0.1:18080`。重启和重试会保留已保存的地址。域名安装会核对状态接口中的地址。已有站点、改域名或修改本地转发端口后，请在后台核对该地址，密码重置和支付回跳会用到它。

在“光构运营”配置渠道、模型和价格。安装不包含付费渠道或真实支付测试。正式使用前核对注册开关、账号、计费、退款和备份，完成[上线检查](./checklist.md)。

### 上传限制

网关默认接受最大 128 MiB 的请求体，参考图、遮罩和表单内容共用这一额度。客户端为提示词和表单预留 256 KiB。单张参考图仍受 20 MiB 和后台单文件上限中较小值的限制。

如需调整总量，设置 `GOUO_MAX_REQUEST_MIB` 为 2–512 的整数，单位 MiB。原生版在 `/etc/gouo/limits.env` 中单独写入该项，执行 `sudo systemctl restart gouo.service gouo-web.service`。Docker 版在 `/etc/gouo/app.env` 中设置，在安装目录执行 `sudo docker compose -p gouo --env-file /etc/gouo/app.env -f deploy/docker-compose.yml -f deploy/installer.yml up -d`。同步检查上游 CDN 或反向代理的请求体限制。刷新前台后生效。

## 3. 失败、重试和维护

- 环境或域名校验失败可返回修改。配置落盘后只按原设置重试，重复运行同一安装包不会重新分配密钥。断线后重新执行第 1 步的 SSH 命令并打开新链接。
- 如果 HTTPS 验证失败，向导会尝试停止公网网关并保留本机服务。检查域名解析、云防火墙和端口冲突，再重试。构建失败请检查软件源、网络、内存和磁盘。服务器上执行 `sudo tail -n 100 /var/log/gouo-install.log` 查看日志，分享前请脱敏。
- 自解压目录为 `/opt/gouo/app`。发现不同版本或手动部署的环境文件时，向导会停止。原生安装会检查已有服务和数据目录。Docker 安装会检查同名容器和卷。此安装包不自动升级、接管、还原或删除已有业务数据。重试不等于数据库回滚。
- 两种模式的配置均在 `/etc/gouo`。请限制访问并加密备份。配置落盘后不能在向导中切换安装类型。初始化期间 `first-password` 暂存初始口令，不要外传，清空后仍需保留空文件。
- 原生版的程序和站点文件在 `/usr/local/lib/gouo`。数据文件为 `/var/lib/gouo/gouo.db`，作品放在 `/var/lib/gouo/assets`，证书保存在 `/var/lib/gouo-web`。备份时先停止两个服务，用 root 权限备份配置和上述两个数据目录的实际内容。systemd 动态用户的目录可能是指向 `/var/lib/private` 的链接，请确认备份包含数据库和作品文件。随后启动服务并核对账号和作品。
- Docker 版项目名为 `gouo`。请使用同一套配置备份 MySQL 和作品数据卷，禁止执行 `down -v`。手动查看时运行 `sudo docker compose -p gouo --env-file /etc/gouo/app.env -f deploy/docker-compose.yml -f deploy/installer.yml ps`。
- 以下命令会按已安装的类型调用 systemd 或 Docker Compose，按需选择执行。重新运行安装包只显示已有服务状态。

```bash
cd /opt/gouo/app
sudo bash deploy.sh status
sudo bash deploy.sh logs
sudo bash deploy.sh stop
sudo bash deploy.sh start
```

## 4. 开发者打包和测试

在仓库根目录用 Python 3.10 以上运行。使用干净的 Git 工作区和已安装的 npm 与 Yarn 依赖。安装包包含当前 HEAD 源码及本次构建生成的 dist 和 server/web/build。请确保生产构建不包含本地凭据。

```bash
npm run build
(cd server/web && yarn build)
python3 -B -m unittest discover -s deploy -p "test_*.py"
python3 -B deploy/package.py
```

产物为 `output/gouo-install.sh`、`output/gouo-install.sh.sha256` 和 `output/gouo-setup-preview.html`。预览版仅模拟交互，不要输入真实凭据。正式发布前应在全新虚拟机演练本机与域名两种安装、首次登录、重启、失败重试及成套备份恢复。
