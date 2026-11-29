"""2.12.7: forum #112 (saved filter sets), #118 (each user's sign-out time; the cookie follows the renewed session),
#125 (ntfy webhook), #84 (server state), GitHub #19 (host comment). Run: python -m unittest discover -s tests"""
import http.server
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from unittest import mock

TMP = tempfile.mkdtemp()
os.makedirs(TMP + '/cfg', exist_ok=True), os.makedirs(TMP + '/state', exist_ok=True)
open(TMP + '/cfg/exporters.json', 'w').write('{}')
os.environ.update(FT_CONFIG_DIR=TMP + '/cfg', FT_STATE_DIR=TMP + '/state')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import api  # noqa: E402
import auth  # noqa: E402
import common  # noqa: E402
import notify  # noqa: E402
from auth import Auth, AuthError  # noqa: E402


class Ntfy(unittest.TestCase):
    def test_split(self):
        self.assertEqual(notify.ntfy_split('https://ntfy.sh/my-flowsphera'), ('https://ntfy.sh/', 'my-flowsphera'))
        self.assertEqual(notify.ntfy_split('https://host.lan/ntfy/alerts_1/'), ('https://host.lan/ntfy/', 'alerts_1'))
        self.assertIsNone(notify.ntfy_split('https://ntfy.sh/'))
        self.assertIsNone(notify.ntfy_split('https://ntfy.sh'))

    def test_body_one_event(self):
        w = {'format': 'ntfy', 'url': 'https://ntfy.sh/t1'}
        b = notify.webhook_body(w, [{'kind': 'ddos', 'sev': 'crit', 'title': 'Атака', 'text': 'line'}], 0, 'https://fs.lan')
        self.assertEqual((b['topic'], b['title'], b['message'], b['priority'], b['tags']), ('t1', 'Атака', 'line', 5, ['rotating_light']))
        self.assertEqual(b['click'], 'https://fs.lan/#v=threats')

    def test_body_many_events_takes_the_worst_priority(self):
        w = {'format': 'ntfy', 'url': 'https://ntfy.sh/t1'}
        b = notify.webhook_body(w, [{'sev': 'info', 'title': 'a', 'text': 'x'}, {'sev': 'warn', 'title': 'b', 'text': 'y'}], 2, '')
        self.assertEqual(b['priority'], 4)
        self.assertIn('4', b['title'])
        self.assertNotIn('click', b)
        self.assertNotIn('**', b['message'])

    def test_validate_needs_a_topic(self):
        old = notify.defaults()['webhook']
        with self.assertRaises(ValueError):
            notify._validate_webhook({'url': 'https://ntfy.sh/', 'format': 'ntfy'}, old)
        self.assertEqual(notify._validate_webhook({'url': 'https://ntfy.sh/x', 'format': 'ntfy'}, old)['format'], 'ntfy')

    def test_sent_as_json_to_the_root(self):
        got = {}

        class R(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                got['path'] = self.path
                got['body'] = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{}')

            def log_message(self, *a):
                pass
        srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), R)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            w = dict(notify.defaults()['webhook'], url=f'http://127.0.0.1:{srv.server_address[1]}/ntfy/fs-alerts', format='ntfy')
            notify.webhook_send(w, notify.webhook_body(w, [{'sev': 'warn', 'title': 'T', 'text': 'x'}], 0, ''))
        finally:
            srv.shutdown()
        self.assertEqual(got['path'], '/ntfy/')
        self.assertEqual(got['body']['topic'], 'fs-alerts')


class HostNotes(unittest.TestCase):
    def tearDown(self):
        api.post_host_names({'items': []})

    def test_note_saved_read_and_on_the_card(self):
        api.post_host_names({'items': [{'ip': '10.0.0.1', 'name': 'NAS', 'note': ' MAC 00:1a  rack 2 '}, {'ip': '10.0.0.2', 'name': 'PC'}]})
        items = {x['ip']: x for x in api.api_host_names({})['items']}
        self.assertEqual(items['10.0.0.1']['note'], 'MAC 00:1a rack 2')
        self.assertNotIn('note', items['10.0.0.2'])
        self.assertEqual(api.host_obj('10.0.0.1')['note'], 'MAC 00:1a rack 2')
        self.assertEqual(api.host_obj('10.0.0.9')['note'], '')

    def test_row_add_without_note_keeps_it_and_delete_drops_it(self):
        api.post_host_names({'items': [{'ip': '10.0.0.1', 'name': 'NAS', 'note': 'keep me'}]})
        r = api.post_names_add('hosts', {'items': [{'ip': '10.0.0.1', 'name': 'NAS 2'}]})
        self.assertEqual((r['changed'], common.load_host_notes()), (1, {'10.0.0.1': 'keep me'}))
        api.post_names_delete('hosts', {'items': ['10.0.0.1']})
        self.assertEqual(common.load_host_notes(), {})

    def test_too_long(self):
        with self.assertRaises(api.BadRequest):
            api.post_host_names({'items': [{'ip': '10.0.0.1', 'name': 'NAS', 'note': 'x' * 201}]})


class FilterSets(unittest.TestCase):
    def test_shape(self):
        ok = auth._filter_sets_ok
        self.assertTrue(ok([]))
        self.assertTrue(ok([{'n': 'Office', 'f': [{'k': 'ip', 'v': '10.0.0.5', 'neg': True}, {'k': 'service', 'v': 'DNS'}]}]))
        self.assertFalse(ok([{'n': '', 'f': [{'k': 'ip', 'v': '1'}]}]))
        self.assertFalse(ok([{'n': 'x', 'f': []}]))
        self.assertFalse(ok([{'n': 'x', 'f': [{'k': 'IP;drop', 'v': '1'}]}]))
        self.assertFalse(ok([{'n': 'x', 'f': [{'k': 'ip', 'v': '1', 'neg': 'yes'}]}]))
        self.assertFalse(ok([{'n': f's{i}', 'f': [{'k': 'ip', 'v': '1'}]} for i in range(21)]))

    def test_saved_with_the_user(self):
        a = Auth()
        a._set_password('olena', 'right-password-1', role='viewer')
        sets = [{'n': 'No backups', 'f': [{'k': 'service', 'v': 'Backup', 'neg': True}]}]
        self.assertEqual(a.set_prefs('olena', {'filter_sets': sets})['prefs']['filter_sets'], sets)
        with self.assertRaises(AuthError):
            a.set_prefs('olena', {'filter_sets': 'nope'})


class SessionTime(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        api.AUTH = Auth()
        api.AUTH._set_password('boss', 'right-password-1', role='admin')
        api.AUTH._set_password('wall', 'right-password-2', role='viewer')
        cls.srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), api.H)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.base = f'http://127.0.0.1:{cls.srv.server_address[1]}'

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def login(self, name, pw):
        req = urllib.request.Request(self.base + '/api/login', data=json.dumps({'username': name, 'password': pw}).encode(), method='POST',
                                     headers={'Content-Type': 'application/json'})
        with urllib.request.urlopen(req) as r:
            c = r.headers['Set-Cookie']
        return c.split(';')[0].split('=', 1)[1], int(c.split('Max-Age=')[1].split(';')[0])

    def test_default_seven_days_and_the_cookie_follows_a_renewal(self):
        tok, age = self.login('boss', 'right-password-1')
        self.assertAlmostEqual(age, 7 * 86400, delta=5)
        s = api.AUTH.sessions[auth._tok_id(tok)]
        s['exp'] = time.time() + 3 * 86400          # 4 days later: the server renews, the cookie must follow (forum #118)
        req = urllib.request.Request(self.base + '/api/me', headers={'Cookie': f'{api.COOKIE}={tok}'})
        with urllib.request.urlopen(req) as r:
            c = r.headers['Set-Cookie']
        self.assertIsNotNone(c)
        self.assertAlmostEqual(int(c.split('Max-Age=')[1].split(';')[0]), 7 * 86400, delta=5)
        with urllib.request.urlopen(req) as r:       # just renewed: no cookie again
            self.assertIsNone(r.headers['Set-Cookie'])

    def test_never_and_the_change_reaches_open_sessions(self):
        tok, _ = self.login('wall', 'right-password-2')
        api.AUTH.update_user('boss', 'wall', session_ttl=0)
        s = api.AUTH.sessions[auth._tok_id(tok)]
        self.assertEqual(s['ttl'], auth.NEVER_TTL)
        self.assertGreater(s['exp'], time.time() + 399 * 86400)
        _, age = self.login('wall', 'right-password-2')
        self.assertGreater(age, 399 * 86400)
        self.assertEqual(api.AUTH.public('wall')['session_ttl'], 0)
        api.AUTH.update_user('boss', 'wall', session_ttl=3600)
        self.assertLess(api.AUTH.sessions[auth._tok_id(tok)]['exp'], time.time() + 3601)

    def test_refused_values(self):
        for bad in (5, -1, True, '3600', 3600.5):
            with self.assertRaises(AuthError):
                api.AUTH.update_user('boss', 'wall', session_ttl=bad)
        api.AUTH.users['ldap:anna'] = {'role': 'viewer', 'source': 'ldap'}
        try:
            with self.assertRaises(AuthError):
                api.AUTH.update_user('boss', 'ldap:anna', session_ttl=0)
        finally:
            del api.AUTH.users['ldap:anna']

    def test_short_ttl_renews_within_the_hour(self):
        api.AUTH.update_user('boss', 'wall', session_ttl=3600)
        tok, age = self.login('wall', 'right-password-2')
        self.assertAlmostEqual(age, 3600, delta=5)
        s = api.AUTH.sessions[auth._tok_id(tok)]
        s['exp'] = time.time() + 1800
        got = []
        self.assertEqual(api.AUTH.session_user(tok, got), 'wall')
        self.assertEqual(got, [3600])


class Status(unittest.TestCase):
    def fake_ch(self, q, *a, **k):
        if 'system.disks' in q:
            return [{'name': 'default', 'free': '50', 'total': '1000'}]
        return [{'v': '24.8', 'up': '100', 'last': str(int(time.time()) - 30)}]

    def test_problems(self):
        on = {'active': True, 'state': 'active/running', 'since': 1, 'restarts': 0, 'status': 'receiving flows'}
        with mock.patch.object(api, 'ch', self.fake_ch), mock.patch.object(api, '_unit_state', return_value=on):
            st = api.api_status({})
        self.assertEqual(st['problems'], ['disk'])          # 95 % used
        self.assertTrue(st['clickhouse']['ok'])
        with mock.patch.object(api, 'ch', side_effect=api.CHError('connection refused')), \
                mock.patch.object(api, '_unit_state', return_value=dict(on, active=False, state='failed/failed')):
            st = api.api_status({})
        self.assertEqual(st['problems'], ['clickhouse', 'collector'])
        self.assertFalse(st['clickhouse']['ok'])


if __name__ == '__main__':
    unittest.main()
