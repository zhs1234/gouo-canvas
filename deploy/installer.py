"""光构单机安装向导。只监听本地回环地址，使用标准库。"""
import base64
import http.client
import json
import os
import re
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# -I 模式下只加载本安装包中的模块。
sys.path.insert(0, str(ROOT / 'deploy'))
import native

STATE = Path('/etc/gouo')
LOG = Path('/var/log/gouo-install.log')
PORT = 18760
TOKEN = secrets.token_urlsafe(32)
STEPS = ['准备 Docker 环境', '生成独立密钥', '构建前台、后台和服务端', '初始化 MySQL 与 Redis', '创建管理员并启动光构', '验证页面和接口', '配置并验证 HTTPS']
progress = {'stage': -1, 'state': 'idle', 'message': ''}
mutex = threading.Lock()
deadline = time.monotonic() + 1800


def run(*args, capture=False, timeout=1800):
    with LOG.open('ab') as out:
        result = subprocess.run(args, cwd=ROOT, check=True, timeout=timeout, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE if capture else out, stderr=out)
    return result.stdout.decode().strip() if capture else ''


def compose(*args):
    return ['docker', 'compose', '-p', 'gouo', '--env-file', str(STATE / 'app.env'),
            '-f', 'deploy/docker-compose.yml', '-f', 'deploy/installer.yml', *args]


def distro():
    return dict(line.split('=', 1) for line in Path('/etc/os-release').read_text().replace('"', '').splitlines() if '=' in line)


def check_host(engine='docker', resume=False):
    release = distro()
    supported = release.get('ID') in ('ubuntu', 'debian') and bool(re.fullmatch('[a-z]+', release.get('VERSION_CODENAME', '')))
    checks = [['操作系统', release.get('PRETTY_NAME', '未知系统'), 'ok' if supported else 'error']]
    mem = os.sysconf('SC_PAGE_SIZE') * os.sysconf('SC_PHYS_PAGES') / 1024**3
    free = shutil.disk_usage('/var/lib').free / 1024**3
    checks += [['可用磁盘', f'{free:.1f} GB · 建议 15 GB 以上', 'ok' if free >= 15 else 'warn'],
               ['系统内存', f'{mem:.1f} GB · 建议 4 GB 以上', 'ok' if mem >= 3.7 else 'warn']]
    if engine == 'native':
        checks.extend(native.checks(ROOT, resume))
    elif not shutil.which('docker'):
        checks.append(['Docker 与 Compose', '安装时自动配置', 'warn'])
    else:
        try:
            docker_check()
            checks.append(['Docker 与 Compose', '已就绪', 'ok'])
        except (OSError, subprocess.SubprocessError, ValueError):
            checks.append(['Docker 与 Compose', '请启动 Docker，确认 Compose 支持 --wait 及 Buildx', 'error'])
    if (ROOT / 'deploy/.env').exists():
        checks.append(['已有配置', '检测到手动部署的 deploy/.env，已停止接管', 'error'])
    return checks


def docker_check():
    if run('docker', 'info', '--format', '{{.OSType}}', capture=True, timeout=20) != 'linux':
        raise ValueError('请使用本机 Linux Docker Engine')
    if '--wait-timeout' not in run('docker', 'compose', 'up', '--help', capture=True, timeout=15):
        raise ValueError('请更新 Docker Compose 插件')
    run('docker', 'buildx', 'version', timeout=15)


def install_docker():
    release = distro()
    system, suite = release['ID'], release['VERSION_CODENAME']
    if system not in ('ubuntu', 'debian') or not re.fullmatch('[a-z]+', suite):
        raise ValueError('仅支持 Ubuntu 和 Debian 正式版')
    for package in ('docker.io', 'podman-docker', 'containerd', 'runc', 'docker-compose'):
        if subprocess.run(['dpkg-query', '-W', '-f=${Status}', package],
                          capture_output=True).stdout == b'install ok installed':
            raise ValueError(f'发现已有 {package}，请先手动配置 Docker Engine 和 Compose。向导不会卸载已有软件。')
    run('apt-get', 'update')
    run('apt-get', 'install', '-y', 'ca-certificates', 'curl')
    repo = f'https://download.docker.com/linux/{system}'
    arch = run('dpkg', '--print-architecture', capture=True)
    source = Path('/etc/apt/sources.list.d/gouo-docker.sources')
    key = Path('/etc/apt/keyrings/gouo-docker.asc')
    text = f'Types: deb\nURIs: {repo}\nSuites: {suite}\nComponents: stable\nArchitectures: {arch}\nSigned-By: {key}\n'
    if source.exists() and source.read_text() != text:
        raise ValueError('检测到不同的 Docker 软件源配置，未覆盖')
    if not source.exists():
        for path in Path('/etc/apt/sources.list.d').iterdir():
            if path.suffix in ('.list', '.sources') and repo in path.read_text(errors='replace'):
                raise ValueError('发现已配置的 Docker 软件源，请先通过原软件源安装 Docker 和 Compose')
        key.parent.mkdir(mode=0o755, exist_ok=True)
        data = run('curl', '-fsSL', '--retry', '3', repo + '/gpg', capture=True)
        if not data.startswith('-----BEGIN PGP PUBLIC KEY BLOCK-----'):
            raise ValueError('Docker 软件源密钥下载失败')
        key.write_text(data + '\n')
        key.chmod(0o644)
        source.write_text(text)
        source.chmod(0o644)
    run('apt-get', 'update')
    run('apt-get', 'install', '-y', 'docker-ce', 'docker-ce-cli', 'containerd.io', 'docker-buildx-plugin', 'docker-compose-plugin')
    run('systemctl', 'enable', '--now', 'docker')
    docker_check()


def validate(data):
    domain = data.get('domain', '')
    user = data.get('admin', '')
    password = data.get('password', '')
    if not all(isinstance(x, str) for x in (domain, user, password)):
        raise ValueError('请检查输入格式')
    domain = domain.lower().strip()
    if domain and (len(domain) > 253 or not re.fullmatch(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}', domain)):
        raise ValueError('只填写完整域名，不含协议、端口或路径')
    if not re.fullmatch('[A-Za-z][A-Za-z0-9_-]{2,11}', user):
        raise ValueError('管理员名以字母开头，使用 3–12 位字母、数字、下划线或短横线')
    if not re.fullmatch(r'[!-~]{16,20}', password) or len(set(password)) < 6:
        raise ValueError('密码需为 16–20 位可打印英文字符，不能包含空格，至少包含 6 种不同字符')
    engine = data.get('engine')
    if engine not in ('native', 'docker'):
        raise ValueError('安装方式无效')
    return {'domain': domain, 'admin': user, 'engine': engine}


def existing():
    if not STATE.exists():
        return None
    for name in ('setup.json', 'app.env', 'first-password'):
        if not (STATE / name).is_file():
            raise ValueError('配置不完整，已停止。请检查 /etc/gouo，切勿删除已有数据卷。')
    saved = json.loads((STATE / 'setup.json').read_text())
    # 第一版只有 Docker 模式，旧配置不包含 engine 字段。
    if not isinstance(saved, dict) or saved.get('engine', 'docker') not in ('native', 'docker'):
        raise ValueError('安装方式配置无效，已停止。请检查 /etc/gouo/setup.json。')
    return saved


def provision(config, password):
    # 独立目录原子落盘。重试时绝不轮换数据库密码、会话密钥或初始账号。
    domain = config['domain']
    env = {'GOUO_INITIAL_ADMIN': config['admin'], 'SESSION_COOKIE_SECURE': 'true' if domain else 'false',
           'GOUO_INITIAL_SERVER_ADDRESS': 'https://' + domain if domain else 'http://127.0.0.1:18080'}
    keys = ['SESSION_SECRET', 'USER_TOKEN_SECRET']
    if config.get('engine') == 'native':
        env.update(native.environment())
    else:
        env.update(PUBLIC_PORT='127.0.0.1:8080', BACKEND_ADMIN_PORT='3000', GOUO_DOMAIN=domain,
                   COMPOSE_PROFILES='https' if domain else '')
        keys.extend(['MYSQL_PASSWORD', 'MYSQL_ROOT_PASSWORD'])
    for key in keys:
        env[key] = secrets.token_hex(32)
    with tempfile.TemporaryDirectory(dir=STATE.parent) as tmp:
        path = Path(tmp)
        (path / 'app.env').write_text(''.join(f'{k}={v}\n' for k, v in env.items()))
        (path / 'first-password').write_text(password + '\n')
        (path / 'setup.json').write_text(json.dumps(config))
        for item in path.iterdir():
            item.chmod(0o600)
        path.rename(STATE)


def preflight(domain, resume, engine='docker'):
    problems = [label + ' · ' + msg for label, msg, level in check_host(engine, resume) if level == 'error']
    if problems:
        raise ValueError('，'.join(problems))
    if domain:
        try:
            socket.getaddrinfo(domain, 443)
        except socket.gaierror:
            raise ValueError('域名还不能解析，请先配置 DNS')
    if resume:
        return
    if engine == 'docker' and shutil.which('docker'):
        label = 'label=com.docker.compose.project=gouo'
        if (run('docker', 'ps', '-aq', '--filter', label, capture=True)
                or any(name.startswith('gouo_') for name in run('docker', 'volume', 'ls', '-q', capture=True).splitlines())):
            raise ValueError('发现已有 gouo 容器或数据卷，拒绝重建密钥。请恢复原配置。')
    for port in ([8080, 3000, 80, 443] if domain else [8080, 3000]):
        with socket.socket() as sock:
            try:
                sock.bind(('0.0.0.0' if port in (80, 443) else '127.0.0.1', port))
            except OSError:
                raise ValueError(f'端口 {port} 已占用。请先调整已有服务，向导不会强制关闭进程。')


def probe(port, path, domain=''):
    # 域名模式直连本机网关，同时校验域名证书，避免误测到其他服务器。
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=6)
    try:
        if domain:
            conn.connect()
            conn.sock = ssl.create_default_context().wrap_socket(conn.sock, server_hostname=domain)
        conn.request('GET', path, headers={'Host': domain} if domain else {})
        response = conn.getresponse()
        body = response.read(512 * 1024)
        if response.status != 200:
            return False
        if path == '/api/status':
            status = json.loads(body)
            if status.get('success') is not True:
                return False
            if domain and status.get('data', {}).get('server_address', '').rstrip('/') != 'https://' + domain:
                raise ValueError('站点地址与域名不一致，请在管理后台检查服务器地址后重试')
            return True
        return b'id="root"' in body and b'<script' in body
    except (OSError, http.client.HTTPException, json.JSONDecodeError, UnicodeError, AttributeError):
        return False
    finally:
        conn.close()


def verify(domain=''):
    for _ in range(60 if domain else 10):
        if domain:
            if probe(443, '/api/status', domain) and probe(443, '/', domain):
                return
        elif probe(8080, '/') and probe(8080, '/api/status') and probe(3000, '/panel'):
            return
        time.sleep(3)
    if domain:
        raise ValueError('HTTPS 尚未就绪。请检查域名 A/AAAA 记录、80/443 端口和防火墙，再重试。')
    raise ValueError('首页、API 或管理端未通过本机检查，请检查服务日志')


def install_docker_services(config):
    domain = config['domain']
    run(*compose('config', '--quiet'))
    progress['stage'] = 2
    # 分开构建，降低小内存服务器的峰值。
    for service in ('web', 'backend'):
        run(*compose('build', service), timeout=5400)
    progress['stage'] = 3
    up = ['up', '-d', '--wait', '--wait-timeout', '360', '--no-build']
    run(*compose(*up, 'db', 'redis'))
    progress['stage'] = 4
    run(*compose(*up, 'backend'))
    # 重试时后端 IP 可能变化，重新创建 Nginx 刷新解析结果。
    run(*compose(*up, '--force-recreate', '--no-deps', 'web'))
    progress['stage'] = 5
    verify()
    username = run(*compose('exec', '-T', 'db', 'sh', '-ec',
                            'MYSQL_PWD="$MYSQL_PASSWORD" mysql -h 127.0.0.1 -ugouo -N -B gouo -e "SELECT username FROM users WHERE role=100 ORDER BY id LIMIT 1"'),
                   capture=True)
    if username != config['admin']:
        raise ValueError('数据库中的初始管理员与配置不符，已停止开放站点')
    run(*compose('exec', '-T', 'backend', 'sh', '-ec', 'test -w /data && mkdir -p /data/gouo-assets && test -w /data/gouo-assets'))
    # MySQL 初始化完成，今后重启只使用数据库中的密码哈希。
    (STATE / 'first-password').write_text('')
    if domain:
        progress['stage'] = 6
        run(*compose(*up, 'gateway'))
        verify(domain)


def install(config, password):
    global deadline
    engine = config.get('engine', 'docker')
    progress.update(engine=engine, stage=0)
    try:
        prior = existing()
        if prior is not None and prior != config:
            raise ValueError('配置发生变化，请刷新并核对后重试')
        preflight(config['domain'], prior is not None, engine)
        if engine == 'native':
            if not (STATE / 'native-built').is_file():
                run('apt-get', 'update')
                run('apt-get', 'install', '-y', '--no-install-recommends', 'ca-certificates', 'curl',
                    'build-essential', 'git', 'tzdata')
        elif not shutil.which('docker'):
            install_docker()
            preflight(config['domain'], prior is not None, engine)
        progress['stage'] = 1
        if not prior:
            provision(config, password)
        password = None
        if engine == 'native':
            native.start(run, ROOT, STATE, progress, config, verify)
        else:
            install_docker_services(config)
        (STATE / 'installed').write_text('ok\n')
        deadline = time.monotonic() + 120
        progress.update(state='done', message='光构安装完成')
        print('安装完成。向导将在两分钟后退出。以后可执行 sudo bash deploy.sh status 查看服务。')
        print('后续访问请在电脑运行 ssh -N -L 13000:127.0.0.1:3000 -L 18080:127.0.0.1:8080 用户名@服务器IP')
    except Exception as error:
        message = str(error) if isinstance(error, ValueError) else '请在服务器查看 /var/log/gouo-install.log'
        if isinstance(error, subprocess.CalledProcessError):
            message = f'命令退出码 {error.returncode}，' + message
        if isinstance(error, subprocess.TimeoutExpired):
            message = '命令超时，' + message
        if not isinstance(error, ValueError):
            with LOG.open('a', encoding='utf-8') as log:
                print(type(error).__name__, str(error), file=log)
        print('安装中断 ·', (native.STEPS if engine == 'native' else STEPS)[progress['stage']], message)
        deadline = time.monotonic() + 1800
        if progress['stage'] == 6:
            try:
                if engine == 'native':
                    run('systemctl', 'stop', 'gouo-web.service', timeout=50)
                    native.configure_web(run, '')
                else:
                    run(*compose('stop', 'gateway'), timeout=50)
            except (OSError, subprocess.SubprocessError):
                message += ' 无法确认网关已停止，请检查网关状态。'
        progress.update(state='error', message=message)


def page():
    icon = base64.b64encode((ROOT / 'public/gouo-logo-64.png').read_bytes())
    return (ROOT / 'deploy/setup.html').read_bytes().replace(b'LOGO_DATA', b'data:image/png;base64,' + icon)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(10)

    def respond(self, data, code=200, mime='application/json'):
        if not isinstance(data, bytes):
            data = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', mime + '; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.end_headers()
        self.wfile.write(data)

    def allowed(self):
        return (self.headers.get('Host') == f'127.0.0.1:{PORT}'
                and secrets.compare_digest(self.headers.get('X-Setup-Token', '').encode(), TOKEN.encode()))

    def do_GET(self):
        if self.path == '/' and self.headers.get('Host') == f'127.0.0.1:{PORT}':
            return self.respond(page(), mime='text/html')
        if not self.allowed():
            return self.respond({'error': '请使用终端打印的完整安装链接'}, 403)
        if self.path == '/status':
            saved = existing()
            engine = saved.get('engine', 'docker') if saved else progress.get('engine')
            return self.respond({**progress, 'config': saved, 'steps': native.STEPS if engine == 'native' else STEPS})
        if self.path in ('/check/native', '/check/docker'):
            return self.respond({'checks': check_host(self.path.rsplit('/', 1)[1])})
        return self.respond({}, 404)

    def do_POST(self):
        if (self.path != '/install' or not self.allowed() or self.headers.get('Origin') != f'http://127.0.0.1:{PORT}'
                or self.headers.get('Content-Type') != 'application/json'):
            return self.respond({}, 403)
        try:
            size = int(self.headers.get('Content-Length', 0))
            if not 0 < size <= 2048:
                raise ValueError('请求大小无效')
            data = json.loads(self.rfile.read(size))
            if not isinstance(data, dict):
                raise ValueError('配置格式无效')
            with mutex:
                if progress['state'] in ('running', 'done') or (STATE / 'installed').exists():
                    return self.respond({'error': '安装已开始或已完成，请刷新查看进度'}, 409)
                prior = existing()
                if prior and data != {'resume': True}:
                    raise ValueError('已有配置，请刷新后按原配置继续')
                config = prior or validate(data)
                progress.update(stage=0, state='running', message='', engine=config.get('engine', 'docker'))
                threading.Thread(target=install, args=(config, data.get('password')), daemon=False).start()
            self.respond({'ok': True})
        except ValueError as error:
            self.respond({'error': str(error)}, 400)


def main():
    import fcntl
    if os.geteuid() != 0:
        sys.exit('请使用 sudo bash deploy.sh')
    os.environ.clear()
    os.environ.update(PATH='/usr/sbin:/usr/bin:/sbin:/bin', HOME='/root', LANG='C.UTF-8',
                      DEBIAN_FRONTEND='noninteractive', DOCKER_HOST='unix:///var/run/docker.sock')
    os.umask(0o022)
    lock = open('/run/gouo-setup.lock', 'a')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit('已有光构向导正在运行，请使用原链接')
    LOG.touch(mode=0o600, exist_ok=True)
    LOG.chmod(0o600)
    saved = existing()
    if len(sys.argv) > 1:
        actions = {'status': ['ps', '-a'], 'logs': ['logs', '--tail', '100'], 'stop': ['stop'], 'start': ['start']}
        if not saved or sys.argv[1] not in actions:
            sys.exit('安装后可用 status、logs、stop、start')
        if saved.get('engine') == 'native':
            sys.exit(subprocess.call(native.maintenance(sys.argv[1])))
        sys.exit(subprocess.call(compose(*actions[sys.argv[1]]), cwd=ROOT))
    if (STATE / 'installed').exists():
        print('光构已安装。为保护已有数据，不再启动安装向导。')
        sys.exit(subprocess.call(native.maintenance('status') if saved.get('engine') == 'native' else compose('ps', '-a'), cwd=ROOT))
    with ThreadingHTTPServer(('127.0.0.1', PORT), Handler) as server:
        server.timeout = 1
        print(f'打开安装向导（请勿分享此链接）\nhttp://127.0.0.1:{PORT}/#{TOKEN}')
        print('如未建立隧道，在电脑另开终端运行 ssh -N -L 18760:127.0.0.1:18760 -L 13000:127.0.0.1:3000 -L 18080:127.0.0.1:8080 用户名@服务器IP')
        print('安装期间保持 SSH 连接。30 分钟内未开始则自动关闭。')
        while progress['state'] == 'running' or time.monotonic() < deadline:
            server.handle_request()


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError) as error:
        sys.exit(f'安装向导无法启动 · {error}')
