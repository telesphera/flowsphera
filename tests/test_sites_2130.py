"""2.13.0: sites — a name, a place and devices; the filter site: (the records of the site's edge devices, all of them
when none is chosen, with their earlier addresses), events of any device of the site, the whole list saved from
Settings with its checks. Run: python -m unittest discover -s tests"""
import json
import os
import re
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
import common  # noqa: E402
import detect  # noqa: E402

SITES = [{'name': 'Kyiv office', 'city': 'Kyiv', 'country': 'ua', 'devices': ['10.0.0.1', '10.0.0.2'], 'edge': ['10.0.0.1']},
         {'name': 'Lviv', 'devices': ['10.1.0.1'], 'lat': 49.84, 'lon': 24.03}]


def scope(flt):
    return api.scope({'f': [json.dumps(flt)], 'range': ['24h'], 't': ['all']})


class Sites(unittest.TestCase):
    def setUp(self):
        api.post_sites({'sites': SITES})

    def tearDown(self):
        api.post_sites({'sites': []})

    def test_saved_and_read(self):
        got = api.api_sites({})['sites']
        self.assertEqual([x['name'] for x in got], ['Default', 'Kyiv office', 'Lviv'])      # (2.13.0) «Default» always, first
        self.assertEqual(got[1]['country'], 'UA')
        self.assertTrue(re.fullmatch(r'[0-9a-f]{8}', got[1]['id']))
        self.assertEqual((got[2]['lat'], got[2]['lon'], got[2]['geo_src']), (49.84, 24.03, 'manual'))
        ids = [x['id'] for x in got]
        api.post_sites({'sites': got})                       # saving again keeps the ids
        self.assertEqual([x['id'] for x in api.api_sites({})['sites']], ids)

    def test_site_filter_counts_the_edge_devices(self):
        where, p, _, _ = scope([{'k': 'site', 'v': 'kyiv OFFICE'}])
        key = [k for k, v in p.items() if isinstance(v, list) and '10.0.0.1' in v][0]
        self.assertEqual(p[key], ['10.0.0.1'])                 # the edge device only, not 10.0.0.2
        self.assertIn(f'exporter IN {{{key}:Array(String)}}', where)
        where, p, _, _ = scope([{'k': 'site', 'v': 'Lviv'}])  # no edge chosen: all its devices
        self.assertIn(['10.1.0.1'], [v for v in p.values() if isinstance(v, list)])

    def test_two_sites_are_either_and_negation(self):
        where, _, _, _ = scope([{'k': 'site', 'v': 'Lviv'}, {'k': 'site', 'v': 'Kyiv office'}])
        self.assertIn(' OR ', where)
        where, _, _, _ = scope([{'k': 'site', 'v': 'Lviv', 'neg': True}])
        self.assertIn('NOT (exporter IN', where)

    def test_unknown_site_is_refused(self):
        with self.assertRaises(api.BadRequest):
            scope([{'k': 'site', 'v': 'Mars'}])

    def test_events_of_any_device_of_the_site(self):
        self.assertTrue(api._event_match({'exporter': '10.0.0.2'}, {'k': 'site', 'v': 'Kyiv office'}))
        self.assertFalse(api._event_match({'exporter': '10.1.0.1'}, {'k': 'site', 'v': 'Kyiv office'}))
        self.assertFalse(api._event_match({'exporter': '10.0.0.2'}, {'k': 'site', 'v': 'Mars'}))

    def test_checks_of_the_list(self):
        bad = [[{'name': 'A', 'devices': ['10.0.0.1']}, {'name': 'B', 'devices': ['10.0.0.1']}],        # one device, two sites
               [{'name': 'A'}, {'name': 'a '}],                                                          # same name
               [{'name': 'x:y'}], [{'name': ''}], [{'name': 'A', 'devices': ['not-an-ip']}], [{'name': 'A', 'lat': 91}]]
        for b in bad:
            with self.assertRaises(api.BadRequest, msg=b):
                api.post_sites({'sites': b})
        r = api.post_sites({'sites': [{'name': ' Two  words ', 'devices': ['10.0.0.9'], 'edge': ['10.0.0.9', '10.9.9.9']}]})['sites']
        self.assertEqual((r[1]['name'], r[1]['edge']), ('Two words', ['10.0.0.9']))     # an edge device must be the site's
        with self.assertRaises(api.BadRequest):
            api.post_sites({'sites': [{'name': 'default'}]})                          # «Default» is taken     # an edge device must be the site's

    def test_summary_counts_edge_devices_and_ignores_site_filters(self):
        from unittest import mock
        now = __import__('time').time()
        seen = []

        def fake_ch(sql, params=None, fmt=None, **k):
            seen.append(sql)
            if 'groupUniqArray(transform' in sql:       # (2.13.0) addresses in two sites
                return [{'int_ip': '192.168.1.10', 's': ['HQ', 'Lviv']}]
            if 'exporter_stats' in sql:
                return [{'exporter': '10.0.0.1', 'lu': str(int(now) - 30)}, {'exporter': '10.0.0.2', 'lu': str(int(now) - 3600)}]
            if 'service' in sql and 'GROUP BY exporter, service' in sql:
                return [{'exporter': '10.0.0.1', 'service': 'Zoom', 'b': '700'}, {'exporter': '10.0.0.2', 'service': 'Netflix', 'b': '9000'}]
            if 'toStartOfInterval' in sql:
                return [{'t': '100', 'exporter': '10.0.0.1', 'b': '5'}, {'t': '100', 'exporter': '10.0.0.2', 'b': '50'}]
            return [{'exporter': '10.0.0.1', 'up': '10', 'down': '20', 'flows': '3'}, {'exporter': '10.0.0.2', 'up': '1000', 'down': '2000', 'flows': '9'},
                    {'exporter': '10.1.0.1', 'up': '7', 'down': '8', 'flows': '1'}]
        ev = [{'exporter': '10.0.0.2', 'sev': 'crit'}, {'exporter': '10.9.9.9', 'sev': 'warn'}]
        with mock.patch.object(api, 'ch', fake_ch), mock.patch.object(api.detect, 'recent', lambda *a, **k: ev), \
                mock.patch.object(api, '_alerts_now_cached', lambda kinds: []), \
                mock.patch.object(api, 'meta_devices', lambda: [{'ip': '10.0.0.1'}, {'ip': '10.0.0.2'}, {'ip': '10.1.0.1'}, {'ip': '10.5.0.1'}]), \
                mock.patch.object(api, 'known_devices', lambda: ['10.0.0.1', '10.0.0.2', '10.1.0.1', '10.5.0.1']):
            r = api.api_sites_summary({'range': ['24h'], 'f': [json.dumps([{'k': 'site', 'v': 'Lviv'}, {'k': 'device', 'v': '10.1.0.1'}])]})
        self.assertEqual(r['overlap']['n'], 1)
        self.assertEqual(r['overlap']['examples'][0][0], '192.168.1.10')
        dflt, kyiv = r['sites'][0], r['sites'][1]
        self.assertEqual((kyiv['up'], kyiv['down'], kyiv['top_service'], kyiv['series']), (10, 20, 'Zoom', [(100, 5)]))   # edge only
        self.assertEqual((kyiv['online'], kyiv['events'], kyiv['events_crit']), (1, 1, 1))     # events: any device of the site
        self.assertEqual((r['sites'][2]['up'], r['sites'][2]['down']), (7, 8))
        self.assertEqual((dflt['name'], dflt['devices'], r['unassigned']), ('Default', ['10.5.0.1'], None))     # (2.13.0) the rest is in «Default»
        self.assertFalse(any("'Lviv'" in x for x in seen))                    # the site: filter was not applied

    def test_links_between_places(self):
        """(2.13.0, forum #81) one line per pair of places: traffic summed, the worst state; none inside a place"""
        from unittest import mock
        import topology
        L = lambda a, b, st, n: {'a': a, 'b': b, 'state': st, 'a_out': n, 'a_in': 0, 'b_out': 0, 'b_in': 0}      # noqa: E731
        topo = {'nodes': {'10.0.0.1': {}, '10.0.0.2': {}, '10.1.0.1': {}, '10.7.0.1': {}, '10.8.0.1': {}, topology.INTERNET: {}},
                'links': [L('10.0.0.1', '10.0.0.2', 'observed', 50),        # inside Kyiv office: no line
                          L('10.0.0.1', '10.1.0.1', 'observed', 100),       # Kyiv office - Lviv
                          L('10.1.0.1', '10.0.0.2', 'gap', 30),             # Lviv - Kyiv office again: summed, worst state
                          L('10.1.0.1', '10.7.0.1', 'observed', 5),         # Lviv - a device of no site, placed by its own city
                          L('10.0.0.1', '10.8.0.1', 'observed', 7),         # a device of no site in the same city as the site: no line
                          L('10.0.0.1', topology.INTERNET, 'observed', 999)]}
        cfg = {'10.7.0.1': {'name': 'far', 'lat': 46.48, 'lon': 30.72}, '10.8.0.1': {'name': 'near', 'lat': 50.4547, 'lon': 30.5238}}
        with mock.patch.object(api, 'network_topology', lambda q: (topo, cfg, '', {}, False, 86400)), \
                mock.patch.object(api, 'exporters_cfg', lambda raw=False: cfg), \
                mock.patch.object(common, 'device_site', lambda c: (c.get('lat'), c.get('lon'), 'manual') if c.get('lat') is not None else
                                  ((50.45, 30.52, 'city') if c.get('city') == 'Kyiv' else (None, None, None))):
            r = api.api_sites_links({'range': ['24h']})['links']
        self.assertEqual(len(r), 2)
        kl = [x for x in r if {x['a'], x['b']} == {'Kyiv office', 'Lviv'}][0]
        self.assertEqual((kl['bytes'], kl['state'], kl['links']), (130, 'gap', 2))
        far = [x for x in r if 'far' in (x['a'], x['b'])][0]
        self.assertEqual((far['bytes'], far['state']), (5, 'observed'))

    def test_meta_and_own_rules_know_sites(self):
        self.assertIn('site', detect.CUSTOM_KEYS)
        js = open(os.path.join(ROOT, 'web', 'app.js')).read()
        keys = re.search(r"const FILTER_KEYS = \[([^\]]*)\]", js).group(1)
        self.assertIn("'site'", keys)
        self.assertEqual(common.site_of('10.0.0.2')['name'], 'Kyiv office')


if __name__ == '__main__':
    unittest.main()
