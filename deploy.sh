#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
if [[ $EUID != 0 ]]; then
  echo "请使用 sudo bash deploy.sh 启动光构安装向导。" >&2
  exit 1
fi
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
if [[ ! -r /etc/os-release ]] || ! grep -Eq '^ID="?(ubuntu|debian)"?$' /etc/os-release; then
  echo "安装向导仅支持 Ubuntu 和 Debian。" >&2
  exit 1
fi
if [[ ! -x /usr/bin/python3 ]]; then
  echo "安装向导需要 Python 3，正在通过系统软件源安装。"
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y python3
fi
exec /usr/bin/python3 -I -u deploy/installer.py "$@"
