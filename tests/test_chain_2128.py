"""2.12.8: the license check-in chain on FlowSphera's side — the token the license server hands over is kept (0600),
sent with the next activation / check-in / renewal request, and never brought back by a settings restore.
The server side and two copies of one installation: flowtrack-license-server tests/test_server.py (test_chain_*).
Run: python -m unittest discover -s tests"""
import os
import sys
import tempfile
import unittest
from unittest import mock

TMP = tempfile.mkdtemp()
os.makedirs(TMP + '/cfg', exist_ok=True), os.makedirs(TMP + '/state', exist_ok=True)
open(TMP + '/cfg/exporters.json', 'w').write('{}')
os.environ.update(FT_CONFIG_DIR=TMP + '/cfg', FT_STATE_DIR=TMP + '/state')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import backup  # noqa: E402
import licensing  # noqa: E402


class Chain(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.old = licensing.STATE_DIR
        licensing.STATE_DIR = self.dir
        self.sent = []

    def tearDown(self):
        licensing.STATE_DIR = self.old

    def post(self, answer):
        def p(path, body, timeout=20):
            self.sent.append((path, dict(body)))
            return answer
        return mock.patch.object(licensing, '_post', p)

    def test_kept_and_sent_next_time(self):
        with self.post({'lease': 'FTS-X', 'chain': 'tok-1'}), mock.patch.object(licensing.ftcore, 'save_lease', lambda *a: None):
            licensing.checkin('FTL-A')
        self.assertEqual(self.sent[-1][1]['chain'], '')                       # nothing kept yet
        f = os.path.join(self.dir, 'license.chain')
        self.assertEqual(open(f).read(), 'tok-1')
        self.assertEqual(oct(os.stat(f).st_mode & 0o777), '0o600')
        with self.post({'license': None, 'chain': 'tok-2'}):
            licensing.renewal('FTL-A')
        self.assertEqual(self.sent[-1][1]['chain'], 'tok-1')
        self.assertEqual(open(f).read(), 'tok-2')

    def test_an_answer_without_a_token_keeps_the_old_one(self):
        open(os.path.join(self.dir, 'license.chain'), 'w').write('tok-1')
        with self.post({'lease': 'FTS-X'}), mock.patch.object(licensing.ftcore, 'save_lease', lambda *a: None):
            licensing.checkin('FTL-A')                                          # a license server before 1.9.0
        self.assertEqual(open(os.path.join(self.dir, 'license.chain')).read(), 'tok-1')

    def test_not_restored_from_a_backup(self):
        self.assertTrue(any(s.endswith('/license.chain') for s in backup.SKIP_RESTORE))


if __name__ == '__main__':
    unittest.main()
