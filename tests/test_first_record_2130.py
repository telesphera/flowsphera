"""(2.13.0, Lab #306) The first record of a long period is found in time order, not with min() over the bucket.
Since the day tier the longest rollup bucket (rollups.CUT) is a day: min(ts) over it read every record of the first day
(216 M on the Lab's base, 1.1 s, twice per host card) for one timestamp. ORDER BY ts LIMIT 1 stops at the first match."""
import os
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp()
os.makedirs(TMP + '/cfg'), os.makedirs(TMP + '/state')
open(TMP + '/cfg/exporters.json', 'w').write('{}')
os.environ.update(FT_CONFIG_DIR=TMP + '/cfg', FT_STATE_DIR=TMP + '/state')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import api  # noqa: E402
import rollups  # noqa: E402

DAY = 86400


class FirstRecord(unittest.TestCase):
    def summary(self, first):
        """api_summary over 7 days whose oldest rollup bucket starts a day; `first` = what the probe of flows answers"""
        calls, oldest = [], 1796083200          # a day boundary: a rollup's bucket, so the records are asked
        start = oldest - 60

        def ch(q, params=None, fmt=None, **kw):
            calls.append(q)
            if 'AS s_oldest' in q:
                return [{'s_bytes': 1, 's_up': 1, 's_down': 0, 's_flows': 1, 's_packets': 1, 's_p_bytes': 0, 's_p_flows': 0,
                         's_oldest': oldest}]
            if 'uniqExactIf' in q:
                return [{'c': 1, 'p': 0}]
            if 'FROM flows' in q and 'toUnixTimestamp(ts) AS t' in q:
                return first
            if 'FROM exporter_stats' in q:
                return [{'t': start}]
            return []
        old = api.ch
        api.ch = ch
        try:
            r = api.api_summary({'range': ['7d'], 'live': ['0']})
        finally:
            api.ch = old
        return r, [q for q in calls if q.startswith('SELECT toUnixTimestamp(') and 'FROM flows' in q], oldest

    def test_the_probe_reads_in_time_order_and_stops(self):
        r, probes, oldest = self.summary([{'t': 1796083200 + 3 * 3600}])
        self.assertEqual(len(probes), 1, probes)
        self.assertIn('ORDER BY ts LIMIT 1', probes[0])
        self.assertNotIn('min(ts)', probes[0])
        self.assertIn(f'+ {rollups.CUT}', probes[0])
        self.assertEqual(r['oldest'], oldest + 3 * 3600)

    def test_no_record_in_the_bucket_keeps_the_bucket(self):
        r, probes, oldest = self.summary([])
        self.assertEqual(r['oldest'], oldest)


if __name__ == '__main__':
    unittest.main()
