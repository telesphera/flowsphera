"""(2.13.0) The collector stamps every record with its device's site (common.site_id): a device in a named site → that
site's id, any other → «default»; a change of sites.json is seen within the cache time."""
import json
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
import common  # noqa: E402


def write(sites):
    common.save_sites(sites)


class SiteId(unittest.TestCase):
    def setUp(self):
        common._site_ids[:] = [0.0, None, {}]

    def test_named_and_default(self):
        write([{'id': 'hq', 'name': 'HQ', 'devices': ['10.0.0.1', '10.0.0.2']}])
        self.assertEqual(common.site_id('10.0.0.1'), 'hq')
        self.assertEqual(common.site_id('10.0.0.9'), common.DEFAULT_SITE)

    def test_change_seen_after_the_cache_time(self):
        # the clock frozen: a busy disk made the two writes take over 5 s (a loaded Optiplex, 03.12) and the test flaky
        with mock.patch('time.time', lambda: 9_000_000_000):
            write([{'id': 'hq', 'name': 'HQ', 'devices': ['10.0.0.1']}])
            self.assertEqual(common.site_id('10.0.0.1'), 'hq')
            write([{'id': 'br', 'name': 'Branch', 'devices': ['10.0.0.1']}])
            os.utime(common.SITES_FILE, (1, 2_000_000_000))           # another mtime, whatever the file system's resolution
            self.assertEqual(common.site_id('10.0.0.1'), 'hq')          # within 5 s: the cached map
        with mock.patch('time.time', lambda: 9_999_999_999):
            self.assertEqual(common.site_id('10.0.0.1'), 'br')


if __name__ == '__main__':
    unittest.main()
