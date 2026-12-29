"""使用 systemd、独立前台网关和 SQLite 的单机安装，无容器依赖。"""
import hashlib
import json
import os
import platform
import shutil
import sqlite3
import subprocess
import tempfile
from pathlib import Path

LIB = Path('/usr/local/lib/gouo')
UNITS = Path('/etc/systemd/system')
DATA = Path('/var/lib/gouo')
SERVICES = ('gouo.service', 'gouo-web.service')
STEPS = ['准备原生运行环境', '生成独立密钥', '编译服务并校验分词文件', '初始化 SQLite 和管理员', '启动前台网关', '验证页面和接口', '申请并验证 HTTPS']
# 与 openai/tiktoken 的 openai_public.py 一致。缓存文件名遵循 tiktoken-go 的约定。
ENCODINGS = {
    'cl100k_base': '223921b76ee99bde995b7ff738513eef100fb51d18c93597a113bcffe865b2a7',
    'o200k_base': '446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d',
}


def assets(root):
    if (root / 'native-assets').is_dir():
        return root / 'native-assets/site', root / 'native-assets/panel'
    return root / 'dist', root / 'server/web/build'


def checks(root, resume):
    arch = platform.machine()
    result = [['处理器', arch, 'ok' if arch in ('x86_64', 'aarch64') else 'error']]
    version = 0
    if Path('/run/systemd/system').is_dir() and shutil.which('systemctl') and shutil.which('systemd-run'):
        version = int(subprocess.check_output(['systemctl', '--version'], text=True).split()[1])
    result.append(['服务管理', f'systemd {version}' if version >= 249 else '需要 systemd 249 或更高版本',
                   'ok' if version >= 249 else 'error'])
    ready = all((path / 'index.html').is_file() for path in assets(root))
    result.append(['前台与管理端', '已随安装包提供' if ready else '请使用完整安装包或先构建两个前端', 'ok' if ready else 'error'])
    if not resume:
        for item in (LIB, DATA, Path('/var/lib/gouo-web'), *(UNITS / unit for unit in SERVICES)):
            if item.exists() or item.is_symlink():
                result.append(['已有安装', f'已存在 {item}，不会接管', 'error'])
    return result


def environment():
    return {
        'GOUO_LISTEN_HOST': '127.0.0.1', 'PORT': '3000', 'GIN_MODE': 'release',
        'SQLITE_PATH': str(DATA / 'gouo.db'), 'SQLITE_BUSY_TIMEOUT': '10000',
        'SQL_MAX_OPEN_CONNS': '5', 'SQL_MAX_IDLE_CONNS': '5',
        'GOUO_ASSET_DIR': str(DATA / 'assets'), 'GOUO_CLOUD_LIBRARY_ENABLED': 'true',
        'LOG_DIR': str(DATA / 'logs'), 'TIKTOKEN_CACHE_DIR': str(DATA / 'tokens'),
        'TZ': 'Asia/Shanghai',
    }


def download(run, url, target, digest):
    run('curl', '-fsSL', '--proto', '=https', '--retry', '3', '--max-time', '600', url, '-o', str(target))
    if hashlib.sha256(target.read_bytes()).hexdigest() != digest:
        raise ValueError(f'{target.name} 文件校验失败，已停止安装')


def encoding_file(name):
    url = f'https://openaipublic.blob.core.windows.net/encodings/{name}.tiktoken'
    return url, hashlib.sha1(url.encode(), usedforsecurity=False).hexdigest()


def go_toolchain(run, work):
    # 使用官方稳定版清单的 SHA-256 校验工具链，不替换宿主机上的 Go。
    arch = {'x86_64': 'amd64', 'aarch64': 'arm64'}[platform.machine()]
    versions = json.loads(run('curl', '-fsSL', '--retry', '3', 'https://go.dev/dl/?mode=json', capture=True))
    for release in versions:
        if release.get('stable') is not True:
            continue
        for entry in release['files']:
            name = entry['filename']
            if name != f"{release['version']}.linux-{arch}.tar.gz" or '/' in name:
                continue
            download(run, 'https://go.dev/dl/' + name, work / 'go.tar.gz', entry['sha256'])
            run('tar', '--no-same-owner', '-xzf', str(work / 'go.tar.gz'), '-C', str(work))
            return
    raise ValueError('未找到匹配此处理器的 Go 稳定版')


def build(run, root):
    site, panel = assets(root)
    LIB.mkdir(mode=0o755, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=LIB) as tmp:
        work = Path(tmp)
        work.chmod(0o755)
        source = work / 'server'
        shutil.copytree(root / 'server', source, ignore=shutil.ignore_patterns(
            'web', 'node_modules', 'data', 'logs', '.env*', 'config.yaml', '.gouo-initial-password', '*.db', '*.exe', '*.key', '*.pem'))
        shutil.copytree(panel, source / 'web/build')
        shutil.copytree(site, work / 'www')
        for tree in (source, work / 'www'):
            tree.chmod(0o755)
            for item in tree.rglob('*'):
                item.chmod(0o755 if item.is_dir() else 0o644)
        # 编译进程使用独立动态用户，不能修改服务文件或读取初始密码。
        go_toolchain(run, work)
        cache = '/var/cache/gouo-build'
        run('systemd-run', '--unit=gouo-build', '--collect', '--wait', '--pipe',
            '--property=DynamicUser=yes', '--property=CacheDirectory=gouo-build',
            '--property=WorkingDirectory=' + str(source), '--setenv=HOME=' + cache,
            '--setenv=CGO_ENABLED=1', '--setenv=GOTOOLCHAIN=local',
            str(work / 'go/bin/go'), 'build', '-p', '2', '-mod=readonly', '-trimpath',
            '-ldflags=-s -w', '-o', cache + '/', '.', './cmd/gouo-web', timeout=5400)
        for binary in ('one-api', 'gouo-web'):
            src = Path(cache) / binary
            if src.is_symlink() or not src.is_file():
                raise ValueError(f'未找到编译产物 {binary}')
            shutil.copyfile(src, work / binary)
            (work / binary).chmod(0o755)
            os.replace(work / binary, LIB / binary)
        # 前端目录只在首次安装时发布。失败重试时沿用同一版产物。
        if not (LIB / 'www').exists():
            (work / 'www').rename(LIB / 'www')
        for name, checksum in ENCODINGS.items():
            url, key = encoding_file(name)
            dest = LIB / key
            if dest.is_file() and hashlib.sha256(dest.read_bytes()).hexdigest() == checksum:
                continue
            try:
                download(run, url, work / name, checksum)
            except Exception as exc:
                raise ValueError(f'无法下载或校验 {name} 分词文件，请检查服务器能否访问 openaipublic.blob.core.windows.net') from exc
            (work / name).chmod(0o644)
            os.replace(work / name, dest)


def unit(name, options):
    return f"""[Unit]
Description=Gouo Canvas {name}
After=network-online.target
Wants=network-online.target

[Service]
DynamicUser=yes
StateDirectory={name}
StateDirectoryMode=0700
WorkingDirectory=/var/lib/{name}
EnvironmentFile=-/etc/gouo/limits.env
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
Restart=on-failure
RestartSec=5
{options}

[Install]
WantedBy=multi-user.target
"""


def configure_web(run, domain):
    options = f'ExecStart={LIB}/gouo-web -root {LIB}/www'
    if domain:
        options += f'\nAmbientCapabilities=CAP_NET_BIND_SERVICE\nEnvironment=GOUO_SITE_DOMAIN={domain}'
    (UNITS / 'gouo-web.service').write_text(unit('gouo-web', options))
    run('systemctl', 'daemon-reload')
    run('systemctl', 'restart', 'gouo-web.service')


def start(run, root, state, progress, config, verify):
    progress['stage'] = 2
    stamp = state / 'native-built'
    if not stamp.exists():
        build(run, root)
        stamp.touch()
    progress['stage'] = 3
    password = state / 'first-password'
    options = [f'EnvironmentFile={state}/app.env',
               'ExecStartPre=/usr/bin/mkdir -p assets tokens logs']
    for name in ENCODINGS:
        _, key = encoding_file(name)
        options.append(f'ExecStartPre=/usr/bin/cp {LIB}/{key} tokens/{key}')
    options.append(f'ExecStart={LIB}/one-api')
    credentials = ['Environment=GOUO_INITIAL_ROOT_PASSWORD_FILE=/dev/null']
    if password.stat().st_size:
        credentials = [f'LoadCredential=first:{password}', 'Environment=GOUO_INITIAL_ROOT_PASSWORD_FILE=%d/first']

    (UNITS / 'gouo.service').write_text(unit('gouo', '\n'.join(options + credentials)))
    run('systemctl', 'daemon-reload')
    run('systemctl', 'restart', 'gouo.service')
    progress['stage'] = 4
    configure_web(run, '')
    progress['stage'] = 5
    verify()
    db = sqlite3.connect((DATA / 'gouo.db').as_uri() + '?mode=ro', uri=True)
    try:
        user = db.execute('SELECT username FROM users WHERE role=100 ORDER BY id LIMIT 1').fetchone()
    finally:
        db.close()
    if user != (config['admin'],):
        raise ValueError('初始管理员记录与配置不一致，已停止开放站点')
    if password.stat().st_size:
        password.write_text('')
        # 移除 systemd 运行时的临时密码副本，并验证重启后的数据库。
        (UNITS / 'gouo.service').write_text(unit('gouo', '\n'.join(options + [
            'Environment=GOUO_INITIAL_ROOT_PASSWORD_FILE=/dev/null'])))
        run('systemctl', 'daemon-reload')
        run('systemctl', 'restart', 'gouo.service')
        verify()
    if config['domain']:
        progress['stage'] = 6
        configure_web(run, config['domain'])
        verify(config['domain'])
    run('systemctl', 'enable', *SERVICES)


def maintenance(action):
    if action == 'logs':
        return ['journalctl', '--no-pager', '-n', '100', '-u', SERVICES[0], '-u', SERVICES[1]]
    return ['systemctl', '--no-pager', action, *SERVICES]
