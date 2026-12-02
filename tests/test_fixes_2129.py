"""(2.12.9) After an upgrade from 1.x on a big database (a customer: 8.9 G records, 48 days): a remade rollup is in use
as soon as its hole is summed, port names reach the tables without a protocol column, the libraries carry the stamp."""
import os
import re
import sys
import tempfile
import threading
import unittest

TMP = tempfile.mkdtemp()
os.makedirs(TMP + '/cfg'), os.makedirs(TMP + '/state')
open(TMP + '/cfg/exporters.json', 'w').write('{}')
os.environ.update(FT_CONFIG_DIR=TMP + '/cfg', FT_STATE_DIR=TMP + '/state')
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import rollups  # noqa: E402

DAY = 86400
END = 1796032800          # 2026-11-30 10:00 UTC, an hour boundary


def recorded(oldest):
    calls, lock = [], threading.Lock()

    def ch(q, params=None, fmt=None, **kw):
        with lock:
            calls.append(q)
        if q.startswith('SELECT toUnixTimestamp(min(ts))'):
            return [{'t': oldest, 'n': 1}]
        if q.startswith('SELECT count()'):
            return [{'n': 0}]
        return []
    return calls, ch


class RemadeTableInUseAfterItsHole(unittest.TestCase):
    def test_hole_done_before_the_new_table_is(self):
        """agg_ext was remade (hole of 3 h), agg_conv is new (48 days) — same cutover: agg_ext is complete after its
        own hours, not after agg_conv's last day (2.12.8: ready_from stayed at the cutover for hours)"""
        calls, ch = recorded(END - 48 * DAY)
        old = rollups.ch
        rollups.ch = ch
        try:
            ok = rollups._fill({'agg_ext': END, 'agg_conv': END}, lambda *a: None, None, {'agg_ext': END - 3 * 3600})
        finally:
            rollups.ch = old
        self.assertTrue(ok)
        done = calls.index("INSERT INTO agg_state (k, v) VALUES ('ready_from:agg_ext', 0)")
        self.assertIn("INSERT INTO agg_state (k, v) VALUES ('since:agg_ext', 0)", calls[done:done + 2])
        conv = [i for i, q in enumerate(calls) if q.startswith('INSERT INTO agg_conv SELECT')]
        self.assertEqual(len(conv), 48 * 24 + 10)     # from 00:00 of the oldest record's day
        self.assertLess(done, conv[30])           # within the first day, not after the 48 days
        ext = [q for q in calls if q.startswith('INSERT INTO agg_ext SELECT')]
        self.assertEqual(len(ext), 3)              # its hole only

    def test_stopped_in_the_hole_stays_incomplete(self):
        stop = threading.Event()
        calls, ch = recorded(END - 2 * DAY)

        def ch2(q, *a, **kw):
            if q.startswith('INSERT INTO agg_ext SELECT'):
                stop.set()
            return ch(q, *a, **kw)
        old = rollups.ch
        rollups.ch = ch2
        try:
            ok = rollups._fill({'agg_ext': END}, lambda *a: None, stop, {'agg_ext': END - 3 * 3600})
        finally:
            rollups.ch = old
        self.assertFalse(ok)
        self.assertNotIn("INSERT INTO agg_state (k, v) VALUES ('ready_from:agg_ext', 0)", calls)


class RelabelWithoutProto(unittest.TestCase):
    def test_tables_without_proto(self):
        calls, ch = recorded(END - DAY)
        old = rollups.ch
        rollups.ch = ch
        try:
            self.assertEqual(rollups.relabel_rollups({17}, {'GTP-U'}, END), 0)
        finally:
            rollups.ch = old
        seen = set()
        for q in calls:
            m = re.match(r'(?:ALTER TABLE|INSERT INTO) ((?:agg|c)_\w+) ', q)
            if not m or m[1] == 'agg_state':
                continue
            seen.add(m[1])
            self.assertIn("l7 IN ('GTP-U')", q)
            self.assertEqual('proto IN (17)' in q, 'proto' in rollups.COLUMNS[m[1]], (m[1], q[:120]))
        self.assertEqual(seen, set(rollups.L7_TABLES))
        self.assertTrue({'agg_dscp_svc', 'agg_app'} <= seen)


class LibrariesStamped(unittest.TestCase):
    def test_vendor_and_fonts_carry_the_stamp(self):
        import api
        out = api.stamp_index(open(os.path.join(ROOT, 'web/index.html'), 'rb').read(), 'S').decode()
        for f in ('vendor/echarts.min.js', 'vendor/world.js', 'vendor/echarts-gl.min.js', 'fonts/fonts.css',
                  'app.css', 'brand.js', 'boot.js'):
            self.assertIn(f'"{f}?v=S"', out)
        self.assertNotIn('?v=S?v=', out)
        self.assertEqual(api.stamp_index(out.encode(), 'T').decode().count('?v=T'), 0)    # stamped once only


class AppsFirstFromRollup(unittest.TestCase):
    """(2.12.9) the first named application comes from agg_app once its history is in, not from every record"""
    def run_apps(self, ready):
        from unittest import mock
        import api
        seen = []

        def ch(q, params=None, fmt=None, **kw):
            seen.append(q)
            return [{'t': 1796000000}] if 'min(ts)' in q else []
        with mock.patch.object(api, 'ch', ch), mock.patch.object(api.rollups, 'ready_from', lambda name=None: ready), \
                mock.patch.object(api, 'app_names', lambda: ({}, {})):
            try:
                api.api_apps({'range': ['24h']})
            except Exception:
                pass                      # the rest of the page is not the point here
        return [q for q in seen if 'min(ts)' in q and "app != ''" in q]

    def test_rollup_when_ready(self):
        q = self.run_apps(0)
        self.assertTrue(q and 'FROM agg_app ' in q[0], q)

    def test_records_while_filling(self):
        q = self.run_apps(1796000000)
        self.assertTrue(q and 'FROM flows ' in q[0], q)

    def test_records_when_rollups_off(self):
        import api
        old, api.USE_ROLLUPS = api.USE_ROLLUPS, False
        try:
            q = self.run_apps(0)
        finally:
            api.USE_ROLLUPS = old
        self.assertTrue(q and 'FROM flows ' in q[0], q)


class CapacityManyInterfaces(unittest.TestCase):
    """(2.12.9) Capacity of 2,400 SNMP interfaces x 30 days: the per-interface Python was quadratic (72 s here, ~45 s at
    the customer); indexed it is well under a second and the answer is the same"""
    def test_fast_and_whole(self):
        import random
        import time as _t
        from unittest import mock
        import api
        random.seed(7)
        today = 1796000000 // 86400 * 86400
        cday, cper = {}, {}
        for dev, cnt in (('10.0.0.1', 1000), ('10.0.0.2', 1000), ('10.0.0.3', 400)):
            for i in range(1, cnt + 1):
                for d in (0, 1):
                    for k in range(30):
                        cday[(dev, i, 'snmp', d, today - k * 86400)] = {'bytes': 10**9, 'm': 288, 'peak': random.random() * 1e9, 'p95': random.random() * 1e8}
                    cper[(dev, i, 'snmp', d)] = {'bytes': 10**10 + i, 'm': 8640, 'secs': 30 * 86400, 'peak': 1e9, 'p95': 1e8, 'first': today - 29 * 86400}
        p = {'_t0': today - 29 * 86400, 't1': today + 3600}
        with mock.patch.object(api, '_five_min', lambda p: 'X'), mock.patch.object(api, '_cap_scope', lambda q: (30, 'UTC', today, dict(p))), \
                mock.patch.object(api, 'ch', lambda *a, **k: []), mock.patch.object(api, 'counter_days', lambda p: (cday, cper)), \
                mock.patch.object(api, 'flows_seen', lambda p, c: {}), mock.patch.object(api, 'exporters_cfg', lambda raw=False: {}), \
                mock.patch.object(api, 'sflow_counters', lambda: {}), mock.patch.object(api, 'view_days', lambda: 90), \
                mock.patch.object(api.snmp, 'load_settings', lambda: {}), mock.patch.object(api.snmp, 'load_data', lambda: {}):
            t = _t.time()
            r = api.api_capacity({})
            took = _t.time() - t
        self.assertLess(took, 10, took)
        self.assertEqual(len(r['interfaces']), 2400)
        x = next(x for x in r['interfaces'] if (x['device'], x['index']) == ('10.0.0.2', 7))
        self.assertEqual((x['source'], x['counters_since'], len(x['days']), x['in']['bytes']), ('snmp', today - 29 * 86400, 30, 10**10 + 7))


if __name__ == '__main__':
    unittest.main()
