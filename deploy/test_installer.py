import http.client
import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import installer as app


class WizardTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.data = {'engine': 'docker', 'admin': 'shawn_1', 'domain': 'Canvas.Example.com', 'password': 'example-test-PW-9876'}
        self.cfg = app.validate(self.data)
        self.patch('STATE', Path(tmp.name) / 'state')
        self.patch('LOG', Path(tmp.name) / 'log')
        self.patch('progress', {'stage': -1, 'state': 'idle', 'message': ''})

    def patch(self, name, value):
        change = patch.object(app, name, value)
        self.addCleanup(change.stop)
        return change.start()

    def test_validate(self):
        self.assertEqual(self.cfg, {'admin': 'shawn_1', 'domain': 'canvas.example.com', 'engine': 'docker'})
        for field, value in [('admin', 'user;exit'), ('admin', '1'), ('domain', 'https://abc.cn'),
                             ('domain', 'test.cn\nPORT=80'), ('domain', '127.0.0.1'), ('password', 'short'),
                             ('password', 'x' * 20), ('password', None)]:
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                app.validate({**self.data, field: value})

    def test_secrets(self):
        app.provision(self.cfg, self.data['password'])
        self.assertEqual(app.existing(), self.cfg)
        env = (app.STATE / 'app.env').read_text()
        self.assertNotIn(self.data['password'], env)
        self.assertIn('GOUO_INITIAL_SERVER_ADDRESS=https://canvas.example.com\n', env)
        keys = {line.split('=', 1)[1] for line in env.splitlines() if line.startswith(('MYSQL_', 'SESSION_SECRET', 'USER_TOKEN_SECRET'))}
        self.assertEqual(len(keys), 4)
        self.assertTrue(all(len(value) == 64 for value in keys))
        (app.STATE / 'app.env').unlink()
        with self.assertRaises(ValueError):
            app.existing()

    @unittest.skipUnless(shutil.which('docker'), '需要 Docker Compose CLI')
    def test_blank_manual_secrets_rejected(self):
        env = {k: v for k, v in os.environ.items() if k not in
               ('MYSQL_PASSWORD', 'MYSQL_ROOT_PASSWORD', 'SESSION_SECRET', 'USER_TOKEN_SECRET')}
        result = subprocess.run(['docker', 'compose', '--env-file', 'deploy/.env.example',
                                 '-f', 'deploy/docker-compose.yml', 'config', '--quiet'],
                                cwd=app.ROOT, env=env, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(any(key in result.stderr for key in
                            [b'MYSQL_PASSWORD', b'MYSQL_ROOT_PASSWORD', b'SESSION_SECRET', b'USER_TOKEN_SECRET']))

    @unittest.skipUnless(shutil.which('docker'), '需要 Docker Compose CLI')
    def test_rendered_compose(self):
        for domain in ['', 'canvas.example.com']:
            with self.subTest(domain=domain):
                self.patch('STATE', app.STATE.parent / (domain or 'local'))
                app.provision({**self.cfg, 'domain': domain}, self.data['password'])
                result = subprocess.check_output(app.compose('config', '--format', 'json'), cwd=app.ROOT)
                self.assertNotIn(self.data['password'].encode(), result)
                services = json.loads(result)['services']
                self.assertEqual('gateway' in services, bool(domain))
                for name in ('web', 'backend'):
                    self.assertEqual(services[name]['ports'][0]['host_ip'], '127.0.0.1')
                for name in ('db', 'redis'):
                    self.assertNotIn('ports', services[name])
                backend = services['backend']
                for service in ('backend', 'web'):
                    self.assertEqual(services[service]['environment']['GOUO_MAX_REQUEST_MIB'], '128')
                self.assertEqual(backend['environment']['SESSION_COOKIE_SECURE'], str(bool(domain)).lower())
                self.assertEqual(backend['secrets'][0]['source'], 'first_password')
                self.assertEqual(backend['environment']['GOUO_INITIAL_ADMIN'], self.cfg['admin'])

                expected = 'https://' + domain if domain else 'http://127.0.0.1:18080'
                self.assertEqual(backend['environment']['GOUO_INITIAL_SERVER_ADDRESS'], expected)

    def test_https_checks_backend_address(self):
        with patch.object(app.http.client, 'HTTPConnection') as client, patch.object(app.ssl, 'create_default_context'):
            response = client.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"success":true,"data":{"server_address":"http://localhost:3000"}}'
            with self.assertRaisesRegex(ValueError, '站点地址'):
                app.probe(443, '/api/status', self.cfg['domain'])
            response.read.return_value = b'{"success":true,"data":{"server_address":"https://canvas.example.com"}}'
            self.assertTrue(app.probe(443, '/api/status', self.cfg['domain']))

    def test_refuse_existing_volumes(self):
        with patch.object(app, 'check_host', return_value=[]), patch.object(shutil, 'which', return_value='docker'), \
                patch.object(app, 'run', side_effect=['', 'gouo_mysql-data']):
            with self.assertRaisesRegex(ValueError, '已有'):
                app.preflight('', False)
        self.assertFalse(app.STATE.exists())

    def test_install_and_resume(self):
        calls = []

        def fake(*args, **options):
            calls.append(args)
            if args[-1] == 'gateway' and 'up' in args:
                self.assertTrue((app.STATE / 'first-password').read_text() == '')
            if options.get('capture'):
                return self.cfg['admin']

        with patch.object(app, 'run', side_effect=fake), patch.object(app, 'preflight'), \
                patch.object(app, 'verify', side_effect=[None, ValueError('HTTPS'), None, None]), \
                patch.object(shutil, 'which', return_value='docker'):
            app.install(self.cfg, self.data['password'])
            self.assertEqual(app.progress['state'], 'error')
            self.assertEqual(calls[-1][-2:], ('stop', 'gateway'))
            self.assertFalse((app.STATE / 'installed').exists())
            original = (app.STATE / 'app.env').read_bytes()
            app.install(self.cfg, None)
            self.assertEqual(app.progress['state'], 'done')
            self.assertTrue((app.STATE / 'installed').exists())
            self.assertEqual(original, (app.STATE / 'app.env').read_bytes())
            self.assertNotIn(self.data['password'], str(calls))
            self.assertNotIn('down', str(calls))

    def test_local_only(self):
        with patch.object(app, 'run', return_value=self.cfg['admin']) as run, patch.object(app, 'preflight'), \
                patch.object(app, 'verify'), patch.object(shutil, 'which', return_value='docker'):
            app.install({**self.cfg, 'domain': ''}, self.data['password'])
            self.assertEqual(app.progress['state'], 'done')
            self.assertNotIn('gateway', str(run.call_args_list))

    def test_wizard_api(self):
        host = '127.0.0.1'
        server = app.ThreadingHTTPServer((host, 0), app.Handler)
        self.addCleanup(server.server_close)
        self.patch('PORT', server.server_port)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        headers = {'Content-Type': 'application/json', 'Origin': f'http://{host}:{app.PORT}', 'X-Setup-Token': app.TOKEN}

        def request(method, path, custom=None, data=None):
            conn = http.client.HTTPConnection(host, app.PORT, timeout=3)
            conn.request(method, path, body=json.dumps(data) if data else None, headers={**headers, **(custom or {})})
            result = conn.getresponse()
            body = result.read()
            conn.close()
            self.assertNotIn(self.data['password'].encode(), body)
            return result.status

        self.assertEqual(request('GET', '/'), 200)
        self.assertEqual(request('GET', '/status', {'X-Setup-Token': 'invalid'}), 403)
        self.assertEqual(request('GET', '/status', {'Host': 'wrong.test'}), 403)
        self.assertEqual(request('POST', '/install', {'Origin': 'https://wrong.test'}, self.data), 403)
        self.assertEqual(request('POST', '/install', data={'admin': 'bad'}), 400)
        with patch.object(app, 'install') as install:
            self.assertEqual(request('POST', '/install', data=self.data), 200)
            self.assertEqual(request('POST', '/install', data=self.data), 409)
            self.assertEqual(request('GET', '/status'), 200)
            self.assertEqual(install.call_count, 1)
        app.progress.update(state='idle')
        app.provision(self.cfg, self.data['password'])
        (app.STATE / 'installed').touch()
        self.assertEqual(request('POST', '/install', data={'resume': True}), 409)


if __name__ == '__main__':
    unittest.main()
