import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import installer as app
import native


class NativeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.password = 'test-example-9876543'
        self.cfg = app.validate({'engine': 'native', 'admin': 'local_admin', 'domain': '', 'password': self.password})
        for module, key, value in (
            (app, 'STATE', self.base / 'config'), (app, 'progress', {}),
            (native, 'DATA', self.base), (native, 'LIB', self.base / 'lib'), (native, 'UNITS', self.base),
        ):
            change = patch.object(module, key, value)
            change.start()
            self.addCleanup(change.stop)
        with sqlite3.connect(self.base / 'gouo.db') as db:
            db.execute('CREATE TABLE users(username TEXT, role INTEGER, id INTEGER PRIMARY KEY)')
            db.execute('INSERT INTO users(username,role) VALUES (?,100)', (self.cfg['admin'],))
        db.close()

    def test_native_environment(self):
        app.provision(self.cfg, self.password)
        env = (app.STATE / 'app.env').read_text()
        self.assertIn('GOUO_LISTEN_HOST=127.0.0.1', env)
        self.assertIn('SQLITE_PATH=', env)
        self.assertIn('GOUO_INITIAL_SERVER_ADDRESS=http://127.0.0.1:18080', env)
        self.assertNotIn('MYSQL_', env)
        self.assertNotIn('REDIS_', env)
        self.assertNotIn('SQL_DSN', env)
        self.assertNotIn(self.password, env)
        self.assertEqual(app.existing(), self.cfg)
        for action in ['start', 'status', 'stop', 'logs']:
            self.assertNotIn('docker', native.maintenance(action))

    def test_local_without_docker(self):
        seen = []

        def run(*args, **kwargs):
            self.assertNotIn('docker', args)
            if args == ('systemctl', 'restart', 'gouo.service'):
                seen.append((self.base / 'gouo.service').read_text())

        with patch.object(app, 'check_host', return_value=[]), patch.object(app, 'run', side_effect=run), \
                patch.object(app, 'verify') as verify, patch.object(native, 'build'), \
                patch.object(app.shutil, 'which', side_effect=AssertionError('不应调用 Docker 检查')), \
                patch.object(app.socket, 'socket'):
            app.install(self.cfg, self.password)
        self.assertEqual(app.progress['state'], 'done')
        self.assertEqual(verify.call_count, 2)
        self.assertIn('EnvironmentFile=-/etc/gouo/limits.env', seen[0])
        self.assertIn('EnvironmentFile=-/etc/gouo/limits.env', (self.base / 'gouo-web.service').read_text())
        self.assertNotIn('app.env', (self.base / 'gouo-web.service').read_text())
        self.assertIn('LoadCredential=first:', seen[0])
        self.assertNotIn('LoadCredential=', seen[-1])
        self.assertNotIn(self.password, str(seen))
        self.assertIn('PASSWORD_FILE=/dev/null', seen[-1])
        self.assertEqual((app.STATE / 'first-password').read_text(), '')
        self.assertNotIn('CAP_NET_BIND_SERVICE', (self.base / 'gouo-web.service').read_text())

    def test_tls_retry_does_not_reinstall(self):
        self.cfg['domain'] = 'canvas.example.com'
        with patch.object(app, 'preflight'), patch.object(app, 'run') as run, \
                patch.object(app, 'verify', side_effect=[None, None, ValueError('TLS'), None, None]), \
                patch.object(native, 'build') as build:
            app.install(self.cfg, self.password)
            self.assertEqual(app.progress['state'], 'error')
            self.assertFalse((app.STATE / 'installed').exists())
            self.assertNotIn('GOUO_SITE_DOMAIN', (self.base / 'gouo-web.service').read_text())
            original = (app.STATE / 'app.env').read_bytes()
            app.install(app.existing(), None)
            self.assertEqual(build.call_count, 1)
            self.assertEqual(original, (app.STATE / 'app.env').read_bytes())
            self.assertEqual(app.progress['state'], 'done')
            self.assertIn('GOUO_SITE_DOMAIN=canvas.example.com', (self.base / 'gouo-web.service').read_text())
            self.assertNotIn('docker', str(run.call_args_list))

    def test_guard_and_hash(self):
        with self.assertRaisesRegex(ValueError, '校验'):
            native.download(lambda *args: None, 'https://example.com', self.base / 'gouo.db', 'bad')
        with self.assertRaisesRegex(ValueError, '安装方式'):
            app.validate({**self.cfg, 'engine': 'other', 'password': self.password})
        (self.base / 'gouo.service').touch()
        checks = native.checks(self.base, False)
        self.assertTrue(any('gouo.service' in msg and level == 'error' for _, msg, level in checks))

    def test_legacy_config(self):
        cfg = {'admin': 'root', 'domain': ''}
        app.provision(cfg, self.password)
        self.assertIn('MYSQL_PASSWORD', (app.STATE / 'app.env').read_text())
        self.assertEqual(json.loads((app.STATE / 'setup.json').read_text()), cfg)
