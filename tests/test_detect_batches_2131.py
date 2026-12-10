"""(2.13.1) The detector at 10,000 records/s: one window gave 17,000 hits, store() sent all their keys as one query
parameter (374 KB) and ClickHouse refused it («Field value too long», 128 KiB per value) — every minute, no event was
stored again. Keys (and listed addresses) now go PARAM_BATCH at a time. Run: python -m unittest discover -s tests"""
import os
import sys
import tempfile
import unittest
import urllib.parse
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
os.environ.setdefault('FT_STATE_DIR', tempfile.mkdtemp())
os.environ.setdefault('FT_CONFIG_DIR', tempfile.mkdtemp())
import detect  # noqa: E402

LIMIT = 128 * 1024


def size(v):
    return len(urllib.parse.quote('[' + ','.join("'" + str(x) + "'" for x in v) + ']'))


class Store(unittest.TestCase):
    def test_many_hits_in_batches_under_the_limit(self):
        hits = [detect._hit('port_scan', f'10.{i // 65536}.{i // 256 % 256}.{i % 256}|203.0.113.{i % 250}', {}, value=1) for i in range(17000)]
        calls = []

        def fake(query, params=None, **kw):
            calls.append((query, params))
            return []
        with mock.patch.object(detect, 'ch', side_effect=fake):
            n = detect.store(hits, 1796818200, 1796818800, [])
        sel = [p for q, p in calls if 'FROM events FINAL' in q]
        self.assertEqual(len(sel), 9)                                     # 17,000 keys / 2,000
        self.assertEqual(sum(len(p['keys']) for p in sel), 17000)
        for p in sel:
            self.assertLessEqual(len(p['keys']), detect.PARAM_BATCH)
            self.assertLess(size(p['keys']), LIMIT)
        self.assertEqual(n, 17000)

    def test_few_hits_one_query_as_before(self):
        calls = []
        with mock.patch.object(detect, 'ch', side_effect=lambda q, p=None, **kw: calls.append((q, p)) or []):
            detect.store([detect._hit('ddos', '10.0.0.1', {}, value=1)], 0, 600, [])
        self.assertEqual(sum('FROM events FINAL' in q for q, _ in calls), 1)


class Batches(unittest.TestCase):
    def test_batches(self):
        self.assertEqual(detect.batches([]), [[]])
        self.assertEqual(detect.batches(range(5), 2), [[0, 1], [2, 3], [4]])
        self.assertEqual(sum(map(len, detect.batches(range(4001)))), 4001)


class Inline(unittest.TestCase):
    """common.ch: an array parameter over PARAM_INLINE goes into the query text (POST body), cast to its type; small ones
    stay parameters. Checked on a real ClickHouse too: 20,000 strings with quotes and backslashes, 30,000 numbers."""
    def run_ch(self, query, params):
        import common
        sent = {}

        class R:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self): return b'{"data": []}'
        def fake(req, timeout=None):
            sent['url'], sent['body'] = req.full_url, req.data.decode()
            return R()
        with mock.patch.object(common.urllib.request, 'urlopen', side_effect=fake):
            common.ch(query, params, fmt='JSON')
        return sent

    def test_long_array_in_the_body(self):
        a = [f"10.0.{i // 256}.{i % 256}|x'y" for i in range(9000)]
        s = self.run_ch("SELECT 1 WHERE key IN {keys:Array(String)} AND kind = {k:String}", {'keys': a, 'k': 'port_scan'})
        self.assertNotIn('param_keys', s['url']); self.assertIn('param_k=port_scan', s['url'])
        self.assertIn("key IN CAST(['10.0.0.0|x\\'y',", s['body']); self.assertIn('AS Array(String))', s['body'])
        self.assertIn('max_query_size=', s['url']); self.assertLess(len(s['url']), 4096)

    def test_short_array_stays_a_parameter(self):
        s = self.run_ch("SELECT 1 WHERE key IN {keys:Array(String)}", {'keys': ['a', 'b']})
        self.assertIn('param_keys=', s['url']); self.assertIn('{keys:Array(String)}', s['body'])


if __name__ == '__main__':
    unittest.main()
