"""从指定的本地 Git 提交生成自包含安装包，禁止打入工作区文件。"""
import base64
import gzip
import hashlib
import io
from pathlib import Path
import subprocess
import tarfile

from installer import ROOT, page


def package():
    revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT).decode().strip()
    raw = subprocess.check_output(['git', 'archive', '--format=tar', revision], cwd=ROOT)
    with tarfile.open(fileobj=io.BytesIO(raw)) as archive:
        files = archive.getnames()
        for entry in archive:
            path = Path(entry.name)
            if (not (entry.isdir() or entry.isfile()) or path.is_absolute() or '..' in path.parts
                    or path.name == '.env' or (path.name.startswith('.env.') and path.name != '.env.example')
                    or path.suffix in ('.key', '.pem', '.db', '.sqlite', '.p12')):
                raise ValueError('请检查打包路径 ' + entry.name)
        for name in ('deploy.sh', 'deploy/installer.py', 'deploy/installer.yml', 'deploy/setup.html',
                     'server/.dockerignore', 'server/model/main.go', 'server/web/yarn.lock', 'package-lock.json'):
            if name not in files:
                raise ValueError('提交缺少 ' + name)
    compressed = gzip.compress(raw, compresslevel=6, mtime=0)
    checksum = hashlib.sha256(compressed).hexdigest()
    launcher = f'''#!/usr/bin/env bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
if [[ $EUID != 0 ]]; then
  echo "请使用 sudo bash gouo-install.sh 启动。" >&2
  exit 1
fi
umask 077
base=/opt/gouo
app="$base/app"
revision={revision}
mkdir -p "$base"
if [[ -e "$app" || -L "$app" ]]; then
  if [[ ! -f "$app/.gouo-release" || "$(cat "$app/.gouo-release")" != "$revision" ]]; then
    echo "已有不同版本或其他安装目录，未覆盖 /opt/gouo/app。" >&2
    exit 1
  fi
else
  work=$(mktemp -d "$base/.setup.XXXXXXXX")
  trap 'rm -rf -- "$work"' EXIT
  tail -n +PAYLOAD_LINE "$0" | base64 -d > "$work/source.tar.gz"
  echo "{checksum}  $work/source.tar.gz" | sha256sum --check --status
  mkdir "$work/source"
  tar --no-same-owner --same-permissions -xzf "$work/source.tar.gz" -C "$work/source"
  echo "$revision" > "$work/source/.gouo-release"
  mv -T "$work/source" "$app"
  rm -f -- "$work/source.tar.gz"
  rmdir "$work"
  trap - EXIT
fi
umask 022
exec bash "$app/deploy.sh" "$@"
exit 1
'''
    launcher = launcher.replace('PAYLOAD_LINE', str(launcher.count('\n') + 1))
    out = ROOT / 'output'
    out.mkdir(exist_ok=True)
    target = out / 'gouo-install.sh'
    target.write_bytes(launcher.encode() + base64.encodebytes(compressed))
    (out / 'gouo-install.sh.sha256').write_text(hashlib.sha256(target.read_bytes()).hexdigest() + '  gouo-install.sh\n', encoding='ascii', newline='\n')
    (out / 'gouo-setup-preview.html').write_bytes(page())
    print(revision, len(files), target.stat().st_size)


if __name__ == '__main__':
    package()
