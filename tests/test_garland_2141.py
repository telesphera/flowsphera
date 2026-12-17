"""2.14.1 (Yegor 16.12): the New Year garland — on by default, an administrator turns it off for everyone (META says so),
each user hides it until the next season (prefs garland_off = the season's year, 0 = shown again).
Run: python -m unittest discover -s tests"""
import os
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp()
os.makedirs(TMP + '/cfg', exist_ok=True), os.makedirs(TMP + '/state', exist_ok=True)
open(TMP + '/cfg/exporters.json', 'w').write('{}')
os.environ.update(FT_CONFIG_DIR=TMP + '/cfg', FT_STATE_DIR=TMP + '/state')
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import api  # noqa: E402
import auth  # noqa: E402


class Garland(unittest.TestCase):
    def tearDown(self):
        if os.path.exists(api.GARLAND_FILE):
            os.remove(api.GARLAND_FILE)

    def test_on_by_default_and_off_for_everyone(self):
        self.assertTrue(api.garland_on())
        self.assertEqual(api.post_garland({'off': True}), {'garland': False})
        self.assertFalse(api.garland_on())
        self.assertEqual(api.post_garland({'off': False}), {'garland': True})

    def test_bad_body_refused(self):
        for body in ({}, {'off': 'yes'}, {'off': 1}):
            with self.assertRaises(api.BadRequest):
                api.post_garland(body)
        self.assertTrue(api.garland_on())

    def test_broken_file_means_on(self):
        open(api.GARLAND_FILE, 'w').write('[1')
        self.assertTrue(api.garland_on())

    def test_admin_only_route(self):
        src = open(os.path.join(ROOT, 'api.py')).read()
        admin = src[src.index('admin_routes = {'):]
        self.assertIn("'/api/garland': lambda: post_garland(body)", admin[:admin.index('\n            }')])

    def test_user_pref(self):
        ok = auth.Auth.PREFS['garland_off']
        for v in (0, 2026, 2030):
            self.assertTrue(ok(v), v)
        for v in (True, 2025, '2026', 1, 3000, None):
            self.assertFalse(ok(v), v)


if __name__ == '__main__':
    unittest.main()
