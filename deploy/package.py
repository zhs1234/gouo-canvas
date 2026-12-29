"""使用本地 Git 提交和两套已构建的前端静态文件生成单文件安装包。"""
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
    if subprocess.check_output(['git', 'status', '--porcelain', '--untracked-files=no'], cwd=ROOT):
        raise ValueError('请先提交源码改动并重新构建前台和管理端')
    raw = subprocess.check_output(['git', 'archive', '--format=tar', revision], cwd=ROOT)
    with tarfile.open(fileobj=io.BytesIO(raw)) as archive:
        files = archive.getnames()
        for entry in archive:
            path = Path(entry.name)
            if (not (entry.isdir() or entry.isfile()) or path.is_absolute() or '..' in path.parts
                    or path.name in ('.env', '.gouo-initial-password') or (path.name.startswith('.env.') and path.name != '.env.example')
                    or path.suffix in ('.key', '.pem', '.db', '.sqlite', '.p12')):
                raise ValueError('请检查打包路径 ' + entry.name)
        for name in ('deploy.sh', 'deploy/native.py', 'server/cmd/gouo-web/main.go', 'deploy/installer.py', 'deploy/installer.yml', 'deploy/setup.html',
                     'server/.dockerignore', 'server/model/main.go', 'server/web/yarn.lock', 'package-lock.json'):
            if name not in files:
                raise ValueError('提交缺少 ' + name)
    # 把两套静态产物随包发布，免 Docker 服务器无需安装 Node、npm 或 Yarn。
    stream = io.BytesIO(raw)
    with tarfile.open(mode='a', fileobj=stream) as archive:
        for folder, target in [('dist', 'site'), ('server/web/build', 'panel')]:
            directory = ROOT / folder
            if not (directory / 'index.html').is_file():
                raise ValueError(f'请先构建 {folder}')
            for entry in sorted(directory.rglob('*')):
                if entry.is_symlink() or entry.name.startswith('.') or entry.suffix in ('.map', '.pem', '.key', '.db'):
                    raise ValueError('构建目录中包含多余文件 ' + str(entry))
                if entry.is_file():
                    rel = entry.relative_to(directory).as_posix()
                    meta = tarfile.TarInfo(f'native-assets/{target}/{rel}')
                    meta.size = entry.stat().st_size
                    with entry.open('rb') as data:
                        archive.addfile(meta, data)
    stream.truncate()
    compressed = gzip.compress(stream.getvalue(), compresslevel=6, mtime=0)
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
