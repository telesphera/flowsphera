"""(2.13.0, storage v3) The cubes kept by the rollups' machinery: the hybrid router (narrow rollups first, a cube only
where a query would read the records, only once it is complete), whole buckets for late records of a day tier, and the
site grouped by its expression (records from before 2.13 carry none)."""
import os
import re
import sys
import tempfile
import time
import unittest

TMP = tempfile.mkdtemp()
os.makedirs(TMP + '/cfg', exist_ok=True), os.makedirs(TMP + '/state', exist_ok=True)
open(TMP + '/cfg/exporters.json', 'w').write('{}')
os.environ.update(FT_CONFIG_DIR=TMP + '/cfg', FT_STATE_DIR=TMP + '/state')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import common  # noqa: E402
import rollups  # noqa: E402

NOW = 1_800_000_000 + 1234
DAY = 86400


class Hybrid(unittest.TestCase):
    def setUp(self):
        self._cubes, rollups.CUBES = rollups.CUBES, '2'
        rollups.time = type('Clock', (), {'time': staticmethod(lambda: NOW)})

    def tearDown(self):
        rollups.CUBES = self._cubes
        rollups.time = time
        rollups._cache.update(st={}, t=0)

    def state(self, cubes_ready=True):
        st = {'version': rollups.VERSION}
        for name, r in rollups.ROLLUPS.items():
            st[f'cutover:{name}'] = 0
            st[f'ready_from:{name}'] = 0 if (cubes_ready or not r.get('cube')) else (NOW // r['bucket'] + 1) * r['bucket']
        rollups._cache.update(st=st, t=float('inf'))

    def test_cubes_are_rollups_too(self):
        cubes = [n for n, r in rollups.ROLLUPS.items() if r.get('cube')]
        self.assertEqual(len(cubes), 10)                       # 5 cubes × hour + day
        self.assertTrue(all(n not in rollups.PREFER for n in cubes))
        self.assertTrue(all(r['keys'][0][0] == 'site' for n, r in rollups.ROLLUPS.items() if r.get('cube')))

    def test_narrow_rollup_first_cube_where_records_were_read(self):
        self.state()
        self.assertEqual(rollups.source(['service'], NOW - 7 * DAY, None, [])[1], 'agg_traffic')
        # a filter no rollup holds (QoS × a conversation): the records before 2.13 — a cube now
        self.assertEqual(rollups.source(['int_ip', 'ext_ip'], NOW - 7 * DAY, None, ['dscp'])[1], 'c_pair')
        sql, _ = rollups.source(['int_ip', 'ext_ip'], NOW - 7 * DAY, None, ['dscp'])
        self.assertIn('FROM c_pair_1d', sql)                    # whole days from the day tier
        self.assertIn('FROM c_pair_1h', sql)                    # the edges from the hour tier

    def test_a_cube_not_complete_is_not_read(self):
        self.state(cubes_ready=False)
        sql, name = rollups.source(['int_ip', 'ext_ip'], NOW - 7 * DAY, None, ['dscp'])
        self.assertTrue(name is None or 'c_pair_1d' not in sql)

    def test_off_switch(self):
        self.state()
        rollups.CUBES = ''
        self.assertIsNone(rollups.source(['int_ip', 'ext_ip'], NOW - 7 * DAY, None, ['dscp'])[1])


class SiteAndLate(unittest.TestCase):
    def test_site_grouped_by_its_expression(self):
        common.save_sites([{'id': 'hq', 'name': 'HQ', 'devices': ['10.0.0.1']}])
        sql = rollups._select(rollups.ROLLUPS['c_traffic_1h'], 'ts >= 0')
        expr = "if(site != '', site, transform(toString(exporter), ['10.0.0.1'], ['hq'], 'default'))"
        self.assertIn(f'{expr} AS site', sql)
        self.assertIn(f', {expr},', sql.split('GROUP BY', 1)[1] + ',')   # not «GROUP BY site»: '' before 2.13
        self.assertNotIn('site', rollups._select(rollups.ROLLUPS['agg_traffic'], 'ts >= 0'))

    def test_late_records_whole_day_for_a_day_tier(self):
        cut = (NOW // DAY + 1) * DAY
        st = {'version': rollups.VERSION}
        for name in rollups.ROLLUPS:
            st[f'cutover:{name}'] = cut
        calls = []
        def ch(q, *a, **k):
            calls.append(q)
            if q.startswith('SELECT k, argMax'):
                return [{'k': k, 'v': v} for k, v in st.items()]
            if 'count() AS n' in q or 'sum(flows) AS n' in q:
                return [{'n': 1 if 'count()' in q else 0}]
            return []
        old_ch, old_wait = rollups.ch, rollups._wait
        rollups.ch, rollups._wait = ch, lambda t, stop: True
        try:
            rollups._late(lambda *a: None, None, rollups.LATE)
        finally:
            rollups.ch, rollups._wait = old_ch, old_wait
        dels = {m[1]: int(m[2]) for q in calls if (m := re.match(r'ALTER TABLE (\w+) DELETE WHERE ts >= toDateTime\((\d+)\)', q))}
        self.assertEqual(dels['c_traffic_1d'], cut - DAY)               # the whole day, not its last 2 hours
        self.assertEqual(dels['c_traffic_1h'], cut - rollups.LATE)
        self.assertEqual(dels['agg_traffic'], cut - rollups.LATE)


if __name__ == '__main__':
    unittest.main()


class MultiPeerInterface(unittest.TestCase):
    """(2.13.0, forum #130) a WireGuard interface with a peer per site: each end says how many devices it leads to"""
    def test_peers_counted_per_interface(self):
        import topology
        cfg = {'10.0.0.1': {'name': 'ZL', 'if_addrs': {'7': ['10.0.0.1/28']}}, '10.0.0.2': {'name': 'HV', 'if_addrs': {'7': ['10.0.0.2/28']}},
               '10.0.0.3': {'name': 'ZN', 'if_addrs': {'7': ['10.0.0.3/28']}}}
        ifaces = [{'exporter': d, 'iface': 7, 'out_bytes': 10, 'in_bytes': 10, 'up': 0, 'down': 0, 'internal': 20} for d in cfg]
        t = topology.build(cfg, [], ifaces, set(cfg))
        mesh = [lk for lk in t['links'] if lk['b'] != topology.INTERNET]
        self.assertEqual(len(mesh), 3)
        self.assertTrue(all(lk['a_peers'] == 2 and lk['b_peers'] == 2 for lk in mesh))


class Acknowledge(unittest.TestCase):
    """(2.13.0, forum #142) an acknowledged stored event leaves the page's lists, stays in the charts and the reports"""
    def test_event_id(self):
        import api
        self.assertEqual(api._eid('port_scan|1.2.3.4|x|2026-12-01 10:20:00'), ('port_scan', '1.2.3.4|x', 1796120400))
        for bad in ('x', 'a|b|2026-13-01 00:00:00', '|b|2026-12-01 00:00:00', 'a|' + 'k' * 700 + '|2026-12-01 00:00:00'):
            self.assertIsNone(api._eid(bad), bad)

    def test_hidden_from_the_list_not_from_the_charts(self):
        import api
        ev = lambda i, ack: {'sev': 'warn', 'kind': 'port_scan', 'title': 't', 'text': '', 'when': '2026-12-01 10:00:00', 'first': '2026-12-01 10:00:00',
                             'last': '2026-12-01 10:10:00', 'stored': True, 'eid': f'port_scan|k{i}|2026-12-01 10:00:00', 'ip': '1.2.3.4', 'src': '1.2.3.4', 'dst': '', 'port': 0}
        old = (api.detect.recent, api._alerts_now_cached, api._acks)
        api.detect.recent = lambda cfg, t0, t1, meta: [ev(0, 0), ev(1, 1), ev(2, 0)]
        api._alerts_now_cached = lambda kinds: []
        api._acks = lambda out: {'port_scan|k1|2026-12-01 10:00:00': {'by': 'noc', 'at': '2026-12-01 11:00:00'}}
        try:
            q = {'from': ['1796112000'], 'to': ['1796122800'], 'f': ['[]']}
            page = api.api_alerts({**q, 'limit': ['30']})
            self.assertEqual((page['matched'], page['acked'], page['stats']['total'], page['open_sev']['warn']), (2, 1, 3, 2))
            self.assertEqual(api.api_alerts({**q, 'limit': ['30'], 'acked': ['1']})['matched'], 3)
            self.assertEqual(len(api.api_alerts(q)['alerts']), 3)                      # a report: every event, marked
        finally:
            api.detect.recent, api._alerts_now_cached, api._acks = old


class SitesGraph(unittest.TestCase):
    """(2.13.0) traffic between sites from the L3 topology: both ways per pair, a hub's transit, a WireGuard hairpin"""
    def run_graph(self, links, rows_svc, rows_if, sites):
        import api
        topo = {'nodes': {d: {} for lk in links for d in (lk['a'], lk['b'])}, 'links': links}
        old = (api.network_topology, api.sites_public, api.ch, api.scope, api.src)
        api.network_topology = lambda q: (topo,)
        api.sites_public = lambda: sites
        api.scope = lambda q: ('1', {'_t0': 0, '_t1': 3600}, '1h', 60)
        api.src = lambda p, cols, **k: 'x WHERE 1'
        api.ch = lambda q, p=None, **k: rows_svc if 'service' in q else rows_if
        try:
            return api.api_sites_graph({'f': ['[]']})
        finally:
            api.network_topology, api.sites_public, api.ch, api.scope, api.src = old

    def lk(self, a, ai, b, bi, ab, ba, ap=1, bp=1):
        return {'a': a, 'b': b, 'a_if': ai, 'b_if': bi, 'a_out': ab, 'b_in': ab, 'b_out': ba, 'a_in': ba, 'a_peers': ap, 'b_peers': bp,
                'a_name': f'if{ai}', 'b_name': f'if{bi}', 'a_addr': '', 'b_addr': '', 'state': 'observed'}

    def site(self, n, devs, dflt=False):
        return {'id': n, 'name': n, 'devices': devs, 'default': dflt}

    def test_hub_transit_and_both_ways(self):
        sites = [self.site('Default', [], True), self.site('HQ', ['1']), self.site('L', ['2']), self.site('W', ['3'])]
        links = [self.lk('1', 5, '2', 1, 100, 40), self.lk('3', 1, '1', 6, 30, 70)]
        r = self.run_graph(links, [{'exporter': '1', 'i': 5, 'service': 'SMB', 'b': 9}], [{'exporter': '1', 'a': 5, 'z': 6, 'b': 25}], sites)
        p = {(x['a'], x['b']): x for x in r['pairs']}
        self.assertEqual((p[('HQ', 'L')]['ab'], p[('HQ', 'L')]['ba']), (100, 40))
        self.assertEqual((p[('HQ', 'W')]['ab'], p[('HQ', 'W')]['ba']), (70, 30))        # sorted names: HQ first, the link ran W → HQ
        self.assertEqual(p[('HQ', 'L')]['services'], [['SMB', 9]])
        self.assertEqual(r['transit'], [{'hub': 'HQ', 'a': 'L', 'b': 'W', 'bytes': 25}])

    def test_every_kind_of_traffic_whatever_the_page_shows(self):
        # between sites the traffic is inside ↔ inside: with the page's «internet» a hub's transit was empty (Sites demo 03.12)
        import api
        seen = []
        old = (api.network_topology, api.sites_public, api.ch, api.scope, api.src)
        api.network_topology = lambda q: (seen.append(('topo', q['t'])), {'nodes': {}, 'links': []})[1:]
        api.sites_public = lambda: []
        api.scope = lambda q: (seen.append(('scope', q['t'])), ('1', {'_t0': 0, '_t1': 3600}, '1h', 60))[1]
        api.src = lambda p, cols, **k: 'x WHERE 1'
        api.ch = lambda q, p=None, **k: []
        try:
            api.api_sites_graph({'f': ['[]'], 't': ['internet']})
        finally:
            api.network_topology, api.sites_public, api.ch, api.scope, api.src = old
        self.assertEqual(seen, [('topo', ['all']), ('scope', ['all'])])

    def test_wireguard_hairpin_and_multi_peer_ends(self):
        # ZL's one wg interface (7) leads to ZN and HV: its counters hold both; the far ends count each way exactly
        sites = [self.site('Default', [], True), self.site('ZL', ['1']), self.site('ZN', ['2']), self.site('HV', ['3'])]
        links = [dict(self.lk('1', 7, '2', 7, 0, 0, 2, 2), a_out=500, b_in=50, b_out=20, a_in=300),
                 dict(self.lk('1', 7, '3', 7, 0, 0, 2, 2), a_out=500, b_in=400, b_out=280, a_in=300)]
        r = self.run_graph(links, [], [{'exporter': '1', 'a': 7, 'z': 7, 'b': 33}], sites)
        p = {(x['a'], x['b']): x for x in r['pairs']}
        self.assertEqual((p[('ZL', 'ZN')]['ab'], p[('ZL', 'ZN')]['ba']), (50, 20))        # both ends shared: the smaller
        self.assertEqual(r['transit'], [{'hub': 'ZL', 'a': 'HV', 'b': 'ZN', 'bytes': 33}])


class SiteSilent(unittest.TestCase):
    """(2.13.0) «Site went silent»: every device of a site made by hand quiet, not while nothing at all sends"""
    def run_check(self, last, now=1_800_000_000):
        import detect
        old = (common.named_sites, detect.ch, common.load_exporters)
        common.named_sites = lambda: [{'id': 'od', 'name': 'Odesa', 'devices': ['10.5.0.1', '10.5.0.2']}, {'id': 'kv', 'name': 'Kyiv', 'devices': ['10.0.0.1']},
                                      {'id': 'e', 'name': 'Empty', 'devices': []}]
        common.load_exporters = lambda: {'10.5.0.2': {'aliases': ['10.5.9.9']}}
        detect.ch = lambda q, p=None, **k: [{'exporter': e, 't': now - age} for e, age in last.items()]
        try:
            return detect.site_silent(now, 5)
        finally:
            common.named_sites, detect.ch, common.load_exporters = old

    def test_whole_site_quiet(self):
        hits = self.run_check({'10.5.0.1': 900, '10.5.0.2': 700, '10.0.0.1': 20})
        self.assertEqual([(h['key'], h['info']['since']) for h in hits], [('od', 1_800_000_000 - 700)])

    def test_one_device_still_sends_by_its_old_address(self):
        self.assertEqual(self.run_check({'10.5.0.1': 900, '10.5.9.9': 30, '10.0.0.1': 20}), [])

    def test_nothing_sends_at_all(self):
        self.assertEqual(self.run_check({'10.5.0.1': 900, '10.0.0.1': 800}), [])

    def test_gone_for_a_week_is_no_event(self):
        self.assertEqual(self.run_check({'10.0.0.1': 20}), [])
