"""2.14.0 (GitHub #23): sites by networks (virtual sites) — stored with networks / device interfaces / quiet minutes,
refused when wrong, the site: filter's condition (its networks or interfaces, read only from the real sites' counted
devices, any kind of traffic), the «Site went quiet» event. Run: python -m unittest discover -s tests"""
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
import api  # noqa: E402
import common  # noqa: E402
import detect  # noqa: E402

AZ = {'name': 'Azure', 'kind': 'nets', 'nets': ['10.50.1.7/16', '10.51.0.0/16'], 'ifaces': [['192.0.2.1', 24]], 'quiet_min': 15, 'city': 'Amsterdam', 'country': 'nl'}


class Store(unittest.TestCase):
    def setUp(self):
        api.known_devices = lambda: ['192.0.2.1', '192.0.2.2']
        api.post_sites({'sites': [{'name': 'Kyiv', 'devices': ['192.0.2.1']}, dict(AZ)]})

    def test_saved_normalised(self):
        az = next(x for x in common.load_sites() if x['name'] == 'Azure')
        self.assertEqual((az['kind'], az['nets'], az['ifaces'], az['quiet_min'], az['devices'], az['country']),
                         ('nets', ['10.50.0.0/16', '10.51.0.0/16'], [['192.0.2.1', 24]], 15, [], 'NL'))
        self.assertTrue(common.site_virtual(az))
        pub = next(x for x in api.sites_public() if x['name'] == 'Azure')
        self.assertEqual((pub['kind'], pub['quiet_min']), ('nets', 15))

    def test_refusals(self):
        for bad in ({**AZ, 'nets': ['nope']}, {**AZ, 'nets': [], 'ifaces': []}, {**AZ, 'ifaces': [['x', 1]]},
                    {**AZ, 'ifaces': [['192.0.2.1', -1]]}, {**AZ, 'quiet_min': 2}, {**AZ, 'devices': ['192.0.2.2']},
                    {**AZ, 'nets': [f'10.{i}.0.0/16' for i in range(65)]}):
            with self.assertRaises(api.BadRequest, msg=str(bad)[:80]):
                api.post_sites({'sites': [{'name': 'Kyiv', 'devices': ['192.0.2.1']}, bad]})


class Filter(unittest.TestCase):
    def setUp(self):
        api.known_devices = lambda: ['192.0.2.1', '192.0.2.2']
        api.post_sites({'sites': [{'name': 'Kyiv', 'devices': ['192.0.2.1'], 'edge': ['192.0.2.1']}, dict(AZ)]})

    def test_condition(self):
        st = common.site_named('azure', ())
        p = {}
        cond, cols = api.vsite_cond(st, p, 'v')
        self.assertEqual(p['vn'], ['10.50.0.0/16', '10.51.0.0/16'])
        self.assertEqual(p['vi'], ['192.0.2.1#24'])
        self.assertEqual(p['vc'], ['192.0.2.1'])             # (re-review 15.12) a site with interfaces: read only on their devices
        # (review 15.12) an empty address never reaches isIPAddressInRange (ClickHouse throws on it)
        for part in ("isIPAddressInRange(if(int_ip = '', '0.0.0.0', int_ip), r)", "isIPAddressInRange(if(ext_ip = '', '0.0.0.0', ext_ip), r)",
                     "toString(in_if)", "toString(out_if)", 'exporter IN {vc:Array(String)}'):
            self.assertIn(part, cond)
        self.assertNotIn('isIPAddressInRange(int_ip, r)', cond)
        self.assertIn("if(if(dir IN ('up', 'internal'), int_ip, ext_ip) = ''", api.vsite_from(st, p, 'v'))
        self.assertEqual(cols, {'exporter', 'int_ip', 'ext_ip', 'in_if', 'out_if'})
        self.assertIn("if(dir IN ('up', 'internal'), int_ip, ext_ip)", api.vsite_from(st, p, 'v'))

    def test_a_tunnel_on_a_device_that_counts_no_site(self):
        """(review 15.12) a tunnel on a core router (not an edge) matched nothing before; (re-review) a site with interfaces is
        read only on their devices, so one flow is never summed from two routers"""
        api.post_sites({'sites': [{'name': 'Kyiv', 'devices': ['192.0.2.1', '192.0.2.2'], 'edge': ['192.0.2.1']},
                                  {**AZ, 'nets': [], 'ifaces': [['192.0.2.2', 12]]}]})
        st = common.site_named('azure', ())
        p = {}
        cond, _ = api.vsite_cond(st, p, 'v')
        self.assertEqual(p['vi'], ['192.0.2.2#12'])
        self.assertEqual(p['vc'], ['192.0.2.2'])              # (re-review) its tunnel is read on its own device, and only there
        self.assertNotIn('isIPAddressInRange', cond)

    def test_networks_and_a_tunnel_never_summed_twice(self):
        """(re-review 15.12) networks on the edge router + a tunnel on the core router: one flow is recorded by both; the site
        is read only on the tunnel's device, so it counts once"""
        api.post_sites({'sites': [{'name': 'Kyiv', 'devices': ['192.0.2.1', '192.0.2.2'], 'edge': ['192.0.2.1']},
                                  {**AZ, 'ifaces': [['192.0.2.2', 12]]}]})
        p = {}
        cond, _ = api.vsite_cond(common.site_named('azure', ()), p, 'v')
        self.assertEqual(p['vc'], ['192.0.2.2'])
        self.assertTrue(cond.startswith('(exporter IN {vc:Array(String)} AND ('))

    def test_scope_any_traffic(self):
        where, p, _, _ = api.scope({'range': ['24h'], 't': ['internet'], 'f': [json.dumps([{'k': 'site', 'v': 'Azure'}])]})
        sql = where
        self.assertNotIn("dir IN ('up', 'down')", sql, 'a site by networks is any kind of traffic')
        self.assertIn('isIPAddressInRange', sql)
        where, p, _, _ = api.scope({'range': ['24h'], 't': ['internet'], 'f': [json.dumps([{'k': 'site', 'v': 'Kyiv'}])]})
        self.assertIn("dir IN ('up', 'down')", where, 'a site of devices keeps the traffic chosen')


class Quiet(unittest.TestCase):
    def setUp(self):
        api.known_devices = lambda: ['192.0.2.1']
        api.post_sites({'sites': [{'name': 'Kyiv', 'devices': ['192.0.2.1']}, dict(AZ)]})

    def run_q(self, now, seen, newest, hourly=0, anything=1):
        def ch(sql, params=None, fmt=None, **kw):
            if 'exporter_stats' in sql:
                return [{'n': anything}]
            if 'agg_conv' in sql:
                return [{'t': hourly}]
            return [{'t': newest}]
        with mock.patch.object(detect, 'ch', ch):
            return detect.site_quiet(now, seen)

    def test_quiet_after_its_minutes(self):
        now, seen = 1_800_000_000, {}
        self.assertEqual(self.run_q(now, seen, newest=now - 30), [])                    # traffic now
        hits = self.run_q(now + 16 * 60, seen, newest=0)                                 # nothing for 16 min (> 15)
        self.assertEqual(len(hits), 1)
        h = hits[0]
        self.assertEqual((h['kind'], h['info']['site'], h['info']['minutes'], h['info']['since']), ('site_quiet', 'Azure', 15, now - 30))
        self.assertEqual(self.run_q(now + 10 * 60, {k: now - 30 for k in seen}, newest=0), [], 'not before its minutes')

    def test_first_look_from_the_hour_never_early(self):
        now, seen = 1_800_000_000, {}
        self.assertEqual(self.run_q(now, seen, newest=0, hourly=now - 3000), [])          # the hour still running: its END counts, not its start
        self.assertEqual(len(self.run_q(now, {}, newest=0, hourly=now - 3 * 3600)), 1)
        self.assertEqual(self.run_q(now, {}, newest=0, hourly=0), [], 'never seen: counted from now')

    def test_every_site_followed_and_the_page_reads_it(self):
        """(review 15.12) the page's «last traffic» is the detector's own record (no hours of records scanned on every
        load, and no page / detection disagreement): a site without quiet minutes is followed too, nothing raised for it"""
        api.post_sites({'sites': [{'name': 'Kyiv', 'devices': ['192.0.2.1']}, {**AZ, 'quiet_min': 0}]})
        now = int(api.time.time())
        self.assertEqual(self.run_q(now, {}, newest=now - 40), [])
        with open(os.path.join(common.STATE_DIR, 'vsite_seen.json')) as f:
            kept = json.load(f)
        az = common.site_named('azure', ())
        sid = str(az.get('id') or az['name'])
        self.assertEqual((kept[sid], kept['_at']), (now - 40, now))
        with mock.patch.object(api, 'ch', side_effect=AssertionError('no query while the record is fresh')):
            self.assertEqual(api.vsite_last(az, '1', {}), (now - 40, True))
        os.utime(os.path.join(common.STATE_DIR, 'vsite_seen.json'))
        with open(os.path.join(common.STATE_DIR, 'vsite_seen.json'), 'w') as f:
            json.dump({sid: now - 40, '_at': now - 600}, f)              # stale (the detection is off): ask, 10 min then a day
        asked = []
        def ch(sql, params=None, fmt=None, **kw):
            asked.append(sql)
            return [{'t': 0}] if 'INTERVAL 1 HOUR' in sql else [{'t': now - 3 * 3600}]
        with mock.patch.object(api, 'ch', ch):
            self.assertEqual(api.vsite_last(az, '1', {}), (now - 2 * 3600, False))      # the hour's END, as the detection; not exact
        self.assertTrue('INTERVAL 1 HOUR' in asked[0] and 'agg_conv' in asked[1] and 'toStartOfHour(now())' in asked[1])

    def test_the_first_look_guess_never_reaches_the_page(self):
        """(review round 3) a site not seen yet starts from a guess (now, or the hour's end); the page's file gets only real
        record times, and the first real record replaces the guess even when it is older (export lag)"""
        now, seen, real = int(api.time.time()), {}, set()
        az = common.site_named('azure', ())
        sid = str(az.get('id') or az['name'])
        def run(newest, hourly=0):
            def ch(sql, params=None, fmt=None, **kw):
                return [{'n': 1}] if 'exporter_stats' in sql else [{'t': hourly}] if 'agg_conv' in sql else [{'t': newest}]
            with mock.patch.object(detect, 'ch', ch):
                detect.site_quiet(now, seen, real)
            with open(os.path.join(common.STATE_DIR, 'vsite_seen.json')) as f:
                return json.load(f)
        self.assertNotIn(sid, run(newest=0))                          # the guess (now) is not written
        self.assertEqual(seen[sid], now)
        self.assertEqual(run(newest=now - 30)[sid], now - 30)         # a real record 30 s old replaces it, not max(guess, real)

    def test_the_detection_reads_a_tunnel_site_on_its_devices(self):
        """(review round 3) as the page: a site with interfaces only on their devices"""
        cond, p = detect.vsite_sql({'nets': ['10.9.0.0/16'], 'ifaces': [['192.0.2.2', 12]]}, {'192.0.2.2': ['192.0.2.9']})
        self.assertEqual(p['vd'], ['192.0.2.2', '192.0.2.9'])
        self.assertTrue(cond.startswith('(exporter IN {vd:Array(String)} AND ('))
        # (round 4) networks alone: on the devices that count the real sites (Kyiv's 192.0.2.1), as the page
        cond, p = detect.vsite_sql({'nets': ['10.9.0.0/16'], 'ifaces': []}, {'192.0.2.1': []})
        self.assertEqual(p['vd'], ['192.0.2.1'])
        self.assertTrue(cond.startswith('(exporter IN {vd:Array(String)} AND ('))

    def test_first_look_reads_the_last_hour_like_the_page(self):
        """(round 4) the detector's first look and the page agree: a record of the last hour is a real time; only a
        complete earlier hour's end otherwise (never «now» for traffic earlier in this hour)"""
        now, seen, real = 1_800_000_000, {}, set()
        az = common.site_named('azure', ())
        sid = str(az.get('id') or az['name'])
        asked = []
        def ch(sql, params=None, fmt=None, **kw):
            asked.append(sql)
            if 'exporter_stats' in sql:
                return [{'n': 1}]
            if params and params.get('c') == now - 3600:
                return [{'t': now - 20 * 60}]                    # 20 min ago, in the last hour
            return [{'t': 0}]
        with mock.patch.object(detect, 'ch', ch):
            hits = detect.site_quiet(now, seen, real)
        self.assertEqual((seen[sid], sid in real), (now - 20 * 60, True))
        self.assertEqual(len(hits), 1)                           # quiet_min 15 < 20: told at once, as the page says

    def test_nothing_received_at_all(self):
        self.assertEqual(self.run_q(1_800_000_000, {}, newest=0, hourly=0, anything=0), [])

    def test_described(self):
        t, x = detect.describe({'kind': 'site_quiet', 'info': {'site': 'Azure', 'since': 1_800_000_000, 'minutes': 15}, 'exporter': '', 'hits': 1, 'port': 0, 'proto': 0, 'src': '', 'dst': ''})
        self.assertIn('Azure', t)
        self.assertIn('15', x)


if __name__ == '__main__':
    unittest.main()


class EventKindsInTheBrowser(unittest.TestCase):
    """(Lab #417) the Detections tab draws every kind from EV_KINDS = [title, text, {params}]: a kind without its params
    object broke the whole tab («Cannot convert undefined or null to object»)"""
    def test_every_kind_has_params(self):
        import re
        js = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'web', 'app.js')).read()
        body = js[js.index('const EV_KINDS = () => ({'):]
        body = body[:body.index('\n});')]
        starts = [(m.group(1), m.start()) for m in re.finditer(r'^  (\w+):\[', body, re.M)]
        for n, (k, at) in enumerate(starts):
            part = body[at:starts[n + 1][1] if n + 1 < len(starts) else len(body)]
            self.assertRegex(re.sub(r'//[^\n]*', '', part).rstrip().rstrip(','), r'\}\]$', f'{k}: [title, text, {{params}}]')
        for k in detect.KINDS:
            if k not in ('custom',):
                self.assertIn(f'  {k}:[', body, f'{k} is drawn in the Detections tab')
