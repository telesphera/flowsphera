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
        self.assertEqual([x['name'] for x in got], ['Kyiv office', 'Lviv'])
        self.assertEqual(got[0]['country'], 'UA')
        self.assertTrue(re.fullmatch(r'[0-9a-f]{8}', got[0]['id']))
        self.assertEqual((got[1]['lat'], got[1]['lon'], got[1]['geo_src']), (49.84, 24.03, 'manual'))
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
        self.assertEqual((r[0]['name'], r[0]['edge']), ('Two words', ['10.0.0.9']))     # an edge device must be the site's

    def test_meta_and_own_rules_know_sites(self):
        self.assertIn('site', detect.CUSTOM_KEYS)
        js = open(os.path.join(ROOT, 'web', 'app.js')).read()
        keys = re.search(r"const FILTER_KEYS = \[([^\]]*)\]", js).group(1)
        self.assertIn("'site'", keys)
        self.assertEqual(common.site_of('10.0.0.2')['name'], 'Kyiv office')


if __name__ == '__main__':
    unittest.main()
