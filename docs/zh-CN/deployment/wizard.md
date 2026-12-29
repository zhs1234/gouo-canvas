# 光构网页安装向导

用于在一台新的 Ubuntu 或 Debian 服务器上首次安装光构。系统需要 SSH、sudo 或 root 权限、可访问软件源和镜像仓库的网络。建议至少 4 GB 内存和 15 GB 可用磁盘。安装包带有本次提交的完整源码，服务器仍需联网下载 Docker 镜像、Node 和 Go 依赖。

## 1. 运行安装包

将 `gouo-install.sh` 放到电脑的当前目录。将下面的 `user@SERVER` 换成服务器 SSH 用户名和地址。可先在 Windows PowerShell 用 `Get-FileHash .\gouo-install.sh` 与随附的 SHA-256 文件核对。

```powershell
scp .\gouo-install.sh user@SERVER:gouo-install.sh
ssh -t -o ExitOnForwardFailure=yes -L 18760:127.0.0.1:18760 -L 13000:127.0.0.1:3000 -L 18080:127.0.0.1:8080 user@SERVER "sudo bash gouo-install.sh"
```

若直接登录 root 且系统未装 sudo，把引号中的命令改为 `bash gouo-install.sh`。自定义 SSH 端口时，给 scp 添加 `-P 端口`，给 ssh 添加 `-p 端口`。已有相同版本源码的用户也可在仓库根目录执行 `sudo bash deploy.sh`，按终端提示另开 SSH 转发。

复制终端中以 `http://127.0.0.1:18760/#` 开头的完整链接，在自己电脑的浏览器中打开。链接包含临时凭据，请勿转发或截图。保持 SSH 会话开启。安装向导只监听服务器本机，未开始安装时 30 分钟后退出。无需开放 18760、3000、8080、3306 或 6379 公网端口。

## 2. 在网页完成安装

1. **环境检测**。查看系统、磁盘、内存和 Docker 状态。若缺少 Python 3，启动器先通过 apt 安装。没有 Docker 时，点击开始安装后才会添加 Docker 官方 apt 源并安装 Engine、Buildx、Compose，启用 Docker 服务。已有冲突软件时会提示手动处理。
2. **站点配置**。公开访问需把完整域名的 A 记录及存在的 AAAA 记录指向服务器，确保 TCP 80、443 端口空闲且外网可达。Caddy 负责申请和续期证书。已有其他网关或暂不公开时选择“仅本机访问”，只使用 SSH 转发测试。两种模式会生成不同的 Cookie 设置。
3. **管理员**。自定义账号与 16–20 位密码，可随机生成。先保存到密码管理器。向导使用独立的初始化文件，首次数据库初始化并通过本机检查后清空该文件。使用其他手动安装方式时仍须按原文档修改默认密码。
4. **安装服务**。确认后按阶段构建前台、后台、Go 服务，启动数据库和缓存。安装后检查网页、状态接口、管理员记录与作品目录。域名模式还会从本机校验域名证书和反向代理。仍需从公网确认 DNS 和网络连通性。
5. **完成安装**。打开站点和 [管理后台](http://127.0.0.1:13000/panel)，仅本机模式的前台在 [本地转发地址](http://127.0.0.1:18080)。两边建议用不同浏览器配置文件，避免同一主机名的 Cookie 相互影响。向导两分钟后退出。重新连接可运行以下命令。

```powershell
ssh -N -L 13000:127.0.0.1:3000 -L 18080:127.0.0.1:8080 user@SERVER
```

在“光构运营”配置渠道、模型和价格。安装不包含付费渠道或真实支付测试。正式使用前核对注册开关、账号、计费、退款和备份，完成[上线检查](./checklist.md)。

## 3. 失败、重试和维护

- 环境或域名校验失败可返回修改。配置落盘后只按原设置重试，重复运行同一安装包不会重新分配密钥。断线后重新执行第 1 步的 SSH 命令并打开新链接。
- 如果 HTTPS 验证失败，向导会尝试停止公网网关并保留本机服务。检查域名解析、云防火墙和端口冲突，再重试。构建失败请检查软件源、网络、内存和磁盘。服务器上执行 `sudo tail -n 100 /var/log/gouo-install.log` 查看日志，分享前请脱敏。
- 自解压目录为 `/opt/gouo/app`。已有不同版本、手动部署环境文件或发现缺少原配置的 gouo 卷时，向导会停止。此安装包不自动升级、接管、还原或删除已有业务数据。重试不等于数据库回滚。
- 配置在 `/etc/gouo`，项目名为 `gouo`。请限制访问并加密备份配置、MySQL 与作品数据，保留同一时间点的备份和对应版本。不要执行 `down -v`。构建与初始化期间 `first-password` 暂存初始口令，不要外传，成功清空后仍需保留空文件用于挂载。
- 二次启动已安装的向导只显示服务状态。运维命令如下。最后一条可用于确认备份前的容器状态，后续手动 Compose 操作要沿用相同的项目名、环境文件和两个配置文件。

```bash
cd /opt/gouo/app
sudo bash deploy.sh status
sudo bash deploy.sh logs
sudo bash deploy.sh stop
sudo bash deploy.sh start
sudo docker compose -p gouo --env-file /etc/gouo/app.env -f deploy/docker-compose.yml -f deploy/installer.yml ps
```

## 4. 开发者打包和测试

在仓库根目录用 Python 3.10 以上运行。打包读取本地 Git HEAD，包含已提交的代码。不会把本机未跟踪的配置、工作区改动或 Git 历史放入安装包。

```bash
python3 -B -m unittest discover -s deploy -p test_installer.py
python3 -B deploy/package.py
```

产物为 `output/gouo-install.sh`、`output/gouo-install.sh.sha256` 和 `output/gouo-setup-preview.html`。预览版仅模拟交互，不要输入真实凭据。正式发布前应在全新虚拟机演练本机与域名两种安装、首次登录、重启、失败重试及成套备份恢复。
