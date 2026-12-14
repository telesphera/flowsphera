"""2.14.0: `sudo flowsphera reset-password [USER] [--random]` — auth.py's command line (users / reset NAME with the password
on stdin) and the shell command's wiring. Run: python -m unittest discover -s tests"""
import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

TMP = tempfile.mkdtemp()
os.makedirs(TMP + '/cfg', exist_ok=True), os.makedirs(TMP + '/state', exist_ok=True)
os.environ.update(FT_CONFIG_DIR=TMP + '/cfg', FT_STATE_DIR=TMP + '/state')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import auth  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Cli(unittest.TestCase):
    def setUp(self):
        for f in (auth.USERS_FILE, auth.SESSIONS_FILE):
            if os.path.exists(f):
                os.remove(f)
        a = auth.Auth()                                   # makes admin / the default password
        a.create_user('anna', 'viewer', 'anna-pass-1')
        a.users['ldap:bob'] = {'role': 'admin', 'source': 'ldap'}
        a._save_users()
        self.tok_admin = a.login('admin', auth.DEFAULT_PASSWORD, '10.0.0.1')
        self.tok_anna = a.login('anna', 'anna-pass-1', '10.0.0.2')

    def run_cli(self, argv, stdin=''):
        out = io.StringIO()
        with mock.patch('sys.stdin', io.StringIO(stdin)), mock.patch('sys.stdout', out):
            rc = auth._cli(argv)
        return rc, out.getvalue()

    def test_users_lists_local_ones_only(self):
        rc, out = self.run_cli(['users'])
        self.assertEqual(rc, 0)
        self.assertEqual(out.splitlines(), ['admin\tadmin', 'anna\tviewer'])

    def test_reset_sets_the_password_and_ends_that_users_sessions(self):
        rc, _ = self.run_cli(['reset', 'admin'], 'brand-new-pass\n')
        self.assertEqual(rc, 0)
        a = auth.Auth()
        with self.assertRaises(auth.AuthError):
            a.login('admin', auth.DEFAULT_PASSWORD, '10.0.0.3')
        self.assertTrue(a.login('admin', 'brand-new-pass', '10.0.0.3'))
        with open(auth.SESSIONS_FILE) as f:
            sess = json.load(f)
        users = [v['user'] for v in sess.values()]
        self.assertEqual(users.count('anna'), 1, 'another user keeps the session')
        self.assertEqual(users.count('admin'), 1, 'only the new sign-in of admin')
        self.assertFalse(a.users['admin'].get('default'))

    def test_refusals(self):
        self.assertEqual(self.run_cli(['reset', 'nobody'], 'brand-new-pass')[0], 2)
        self.assertEqual(self.run_cli(['reset', 'ldap:bob'], 'brand-new-pass')[0], 3)
        self.assertEqual(self.run_cli(['reset', 'anna'], 'short')[0], 4)
        self.assertEqual(self.run_cli(['reset', 'anna'], 'x' * 300)[0], 4)
        self.assertTrue(auth.Auth().login('anna', 'anna-pass-1', '10.0.0.4'), 'nothing changed by a refusal')
        self.assertEqual(self.run_cli(['what'])[0], 1)


class Shell(unittest.TestCase):
    def test_command_wired(self):
        with open(os.path.join(ROOT, 'deploy', 'flowsphera')) as f:
            sh = f.read()
        self.assertIn('  reset-password)', sh)
        body = sh.split('  reset-password)')[1].split('  reconfigure)')[0]
        self.assertIn('auth.py', body)
        self.assertIn('systemctl stop flowsphera-web', body)
        self.assertLess(body.index('systemctl stop flowsphera-web'), body.index('au reset'))
        self.assertLess(body.index('au reset'), body.index('systemctl start flowsphera-web'))
        self.assertIn('--random', body)
        self.assertIn('stty -echo', body)
        self.assertEqual(sh.count('reset-password [USER] [--random]'), 2)       # header + usage (en)
        self.assertIn('reset-password [КОРИСТУВАЧ] [--random]', sh)


if __name__ == '__main__':
    unittest.main()
