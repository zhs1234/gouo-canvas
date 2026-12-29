"""用临时 SQLite 和回环端口验证真实原生程序。不接触现有配置或渠道。"""
import base64
import http.client
import shutil
import sqlite3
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


def check_library(public, password, first, restored=False):
    cookie = ''
    path = '/api/gouo/tasks/smoke-image'
    png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')

    def call(method, url, data=None, *, mime='application/json', expected=200, account=None):
        nonlocal cookie
        client = http.client.HTTPConnection('127.0.0.1', public, timeout=10)
        try:
            headers = {'Origin': f'http://127.0.0.1:{public}', 'Content-Type': mime}
            if cookie:
                headers['Cookie'] = cookie
            if account is not None:
                headers['X-Gouo-User'] = str(account)
            if isinstance(data, dict):
                data = json.dumps(data).encode()
            client.request(method, url, data, headers)
            result = client.getresponse()
            body = result.read()
            assert result.status == expected, (method, url, result.status)
            if result.getheader('Set-Cookie'):
                cookie = result.getheader('Set-Cookie').split(';')[0]
            if expected != 200 or url.endswith('/content'):
                return body
            payload = json.loads(body)
            assert payload['success'], (method, url, payload.get('message'))
            return payload.get('data')
        finally:
            client.close()

    call('GET', path, expected=401)
    user = {'username': 'smoke_user', 'password': password}
    if first:
        call('POST', '/api/user/register', user)
    account = call('POST', '/api/user/login', user)
    assert account['role'] == 1
    call('GET', path, account=account['id'] + 1, expected=409)
    if first:
        form = (b'--smoke\r\nContent-Disposition: form-data; name="file"; filename="test.png"\r\n'
                b'Content-Type: image/png\r\n\r\n' + png + b'\r\n--smoke--\r\n')
        mime = 'multipart/form-data; boundary=smoke'
        asset = call('POST', '/api/gouo/assets', form, mime=mime)
        again = call('POST', '/api/gouo/assets', form, mime=mime)
        assert again['deduplicated'] and again['id'] == asset['id']
        call('PUT', path, {'schema_version': 1, 'operation': 'generation', 'status': 'done',
                           'prompt': 'smoke', 'params': {}, 'result_meta': {},
                           'assets': [{'asset_id': asset['id'], 'role': 'output', 'position': 0}]})
        call('POST', path + '/hide', {})
        assert call('GET', path)['hidden_at'] > 0
        call('POST', path + '/restore', {})
    task = call('GET', path)
    assert task['hidden_at'] == 0 and task['prompt'] == 'smoke'
    url = task['assets'][0]['asset']['content_url']
    assert call('GET', url) == png
    cookie = ''
    if first:
        call('POST', '/api/user/register', {'username': 'smoke_other', 'password': password})
    call('POST', '/api/user/login', {'username': 'smoke_other', 'password': password})
    call('GET', path, expected=404)
    call('GET', url, expected=404)
    stage = '上传去重与回收站恢复' if first else ('备份恢复后原图一致' if restored else '服务重启后原图一致')
    print('通过 普通用户登录、作品读取、账号隔离', stage)


def test(backend, gateway, site):
    if not __debug__:
        raise RuntimeError('请勿在禁用断言的模式下运行验收测试')
    username = 'setup_test'
    password = secrets.token_hex(10)
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        secret = directory / 'first-password'
        secret.write_text(password + '\n')
        api, public = port(), port()
        while public == api:
            public = port()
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
        # 仅为隔离的本机测试库提供 MySQL 启动验证，不读取工作环境的 SQL_DSN。
        mysql = os.getenv('GOUO_SMOKE_MYSQL')
        if mysql:
            if '@tcp(127.0.0.1:' not in mysql or not mysql.endswith('/gouo_smoke'):
                raise ValueError('只允许本机独立空库 gouo_smoke')
            env['SQL_DSN'] = mysql
        user_password = secrets.token_hex(10)
        for turn in ((1, 2) if mysql else (1, 2, 3)):
            if turn == 2 and not mysql:
                # 模拟上个版本留下的订单和作品，下一次启动必须完成迁移并保留数据。
                with sqlite3.connect(directory / 'gouo.db') as db:
                    db.execute('ALTER TABLE orders DROP COLUMN points')
                    db.execute("INSERT INTO orders (trade_no, quota, status) VALUES ('legacy-smoke', 135, 'closed')")
                    db.execute('DROP TABLE gouo_pending_files')
                db.close()
            if turn == 3:
                # 两个服务都已停止，模拟从备份恢复到新的数据库和素材目录。
                with sqlite3.connect(directory / 'gouo.db') as source, sqlite3.connect(directory / 'restored.db') as dest:
                    source.backup(dest)
                    assert dest.execute('PRAGMA integrity_check').fetchone() == ('ok',)
                source.close()
                dest.close()
                shutil.copytree(directory / 'assets', directory / 'restored-assets')
                env.update(SQLITE_PATH=str(directory / 'restored.db'), GOUO_ASSET_DIR=str(directory / 'restored-assets'))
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
                    if mysql:
                        assert not (directory / 'gouo.db').exists()
                    else:
                        assert Path(env['SQLITE_PATH']).stat().st_size > 0
                        if turn >= 2:
                            with sqlite3.connect(env['SQLITE_PATH']) as db:
                                assert db.execute("SELECT quota, points FROM orders WHERE trade_no='legacy-smoke'").fetchone() == (135, 0)
                                assert db.execute('SELECT COUNT(*) FROM gouo_pending_files').fetchone() == (0,)
                            db.close()
                    if turn != 2 or mysql:
                        check_library(public, user_password, turn == 1, restored=turn == 3)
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
