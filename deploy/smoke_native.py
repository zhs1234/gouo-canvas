"""用临时 SQLite 和回环端口验证真实原生程序。不接触现有配置或渠道。"""
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time


def port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def request(number, path, data=None):
    client = http.client.HTTPConnection('127.0.0.1', number, timeout=4)
    try:
        client.request('POST' if data else 'GET', path, json.dumps(data) if data else None,
                       {'Content-Type': 'application/json'})
        result = client.getresponse()
        return result.status, result.read()
    finally:
        client.close()


def test(backend, gateway, site):
    username = 'setup_test'
    password = secrets.token_hex(10)
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        secret = directory / 'first-password'
        secret.write_text(password + '\n')
        api, public = port(), port()
        env = {k: v for k, v in os.environ.items() if k.upper() in
               ('PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'WINDIR', 'LANG')}
        env.update(GOUO_LISTEN_HOST='127.0.0.1', GOUO_INITIAL_ADMIN=username,
                   GOUO_INITIAL_SERVER_ADDRESS='https://canvas.example.com', GOUO_MAX_REQUEST_MIB='64',
                   GOUO_INITIAL_ROOT_PASSWORD_FILE=str(secret), PORT=str(api),
                   SQLITE_PATH=str(directory / 'gouo.db'), SQL_MAX_OPEN_CONNS='5',
                   GOUO_ASSET_DIR=str(directory / 'assets'), USER_TOKEN_SECRET=secrets.token_hex(32),
                   SESSION_SECRET=secrets.token_hex(32))
        # 仅限无外网的本机测试，不改变发行版计费设置。
        if os.getenv('GOUO_SMOKE_OFFLINE') == '1':
            env['DISABLE_TOKEN_ENCODERS'] = 'true'
        for turn in (1, 2):
            children = []
            log = directory / 'test.log'
            try:
                with log.open('wb') as output:
                    for command in ([str(backend)], [str(gateway), '-root', str(site), '-port', str(public), '-api-port', str(api)]):
                        children.append(subprocess.Popen(command, cwd=tmp, env=env, stdout=output, stderr=output))
                    for _ in range(120):
                        if any(child.poll() is not None for child in children):
                            raise RuntimeError('服务异常退出')
                        try:
                            status, body = request(public, '/api/status')
                            if status == 200 and json.loads(body)['success']:
                                assert json.loads(body)['data']['server_address'] == 'https://canvas.example.com'
                                assert json.loads(body)['data']['gouo_max_request_bytes'] == 64 * 1024 ** 2
                                break
                        except OSError:
                            pass
                        time.sleep(.25)
                    else:
                        raise RuntimeError('等待服务超时')
                    assert request(public, '/')[1] == (site / 'index.html').read_bytes()
                    assert request(public, '/user/reset')[1] == (site / 'index.html').read_bytes()
                    assert request(public, '/assets/missing.js')[0] == 404
                    assert request(public, '/panel')[1] != request(api, '/panel')[1]
                    assert b'id="root"' in request(api, '/panel')[1]
                    status, body = request(api, '/api/user/login', {'username': username, 'password': password})
                    login = json.loads(body)
                    assert status == 200 and login.get('success') and login['data']['role'] == 100
                    assert login['data']['username'] == username
                    assert (directory / 'gouo.db').stat().st_size > 0
                    secret.write_text('')
                    print('通过', turn, '首页、SPA、静态资源、接口、管理页面、管理员登录')
            except Exception:
                print(log.read_text(errors='replace')[-1200:].replace(password, '***'), file=sys.stderr)
                raise
            finally:
                for child in reversed(children):
                    if child.poll() is None:
                        child.terminate()
                    child.wait(timeout=10)


if __name__ == '__main__':
    test(*(Path(name).resolve() for name in sys.argv[1:]))
