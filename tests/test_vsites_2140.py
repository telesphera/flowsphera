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

    def test_inside_chosen_by_hand_stays_inside(self):
        """(ultra review) only the default «internet» is widened: t=internal keeps its inside-only records, as the
        callers that branch on q['t'] == 'internal' read both ends as inside hosts"""
        where, _, _, _ = api.scope({'range': ['24h'], 't': ['internal'], 'f': [json.dumps([{'k': 'site', 'v': 'Azure'}])]})
        self.assertIn("dir IN ('internal', 'internal_back')", where)


class QuietEventNamesItsSite(unittest.TestCase):
    """(ultra review) detect.recent() carried no site for site_quiet: the Sites page counted 0 events and site:X hid them"""
    def test_recent_carries_the_site(self):
        row = {'kind': 'site_quiet', 'key': 'abc', 'first_seen': 1_800_000_000, 'last_seen': 1_800_000_600, 'hits': 1,
               'exporter': '', 'src': '', 'dst': '', 'port': 0, 'proto': 0, 'value': 0,
               'info': json.dumps({'site': 'Azure', 'since': 1_800_000_000, 'minutes': 15})}
        with mock.patch.object(detect, 'ch', lambda *a, **k: [dict(row)]):
            out = detect.recent(detect.load_config(), 1_799_999_000, 1_800_001_000)
        self.assertEqual([e.get('site') for e in out], ['Azure'])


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

    def seen_file(self):
        with open(os.path.join(common.STATE_DIR, 'vsite_seen.json')) as f:
            return json.load(f)

    def sid(self):
        az = common.site_named('azure', ())
        return az, str(az.get('id') or az['name'])

    def run_how(self, now, seen, how, newest=0, last_hour=0, hourly=0, fail=False):
        """the detector's minute with fake answers: newest = the last QUIET_LOOK, last_hour = the first look's hour of
        records, hourly = the hourly totals' newest bucket"""
        asked = []
        def ch(sql, params=None, fmt=None, **kw):
            asked.append((sql, params))
            if 'exporter_stats' in sql:
                return [{'n': 1}]
            if fail:
                raise detect.CHError('Timeout exceeded')
            if 'agg_conv' in sql:
                return [{'t': hourly}]
            return [{'t': last_hour if params.get('c') == now - 3600 else newest}]
        with mock.patch.object(detect, 'ch', ch):
            return detect.site_quiet(now, seen, how), asked

    def test_every_site_followed_and_the_page_reads_only_the_file(self):
        """(review 15.12) the detection is the one place that knows a site's last traffic; the page reads its file and
        runs NO query; a site without quiet minutes is followed too (nothing raised for it)"""
        api.post_sites({'sites': [{'name': 'Kyiv', 'devices': ['192.0.2.1']}, {**AZ, 'quiet_min': 0}]})
        az, sid = self.sid()
        now = int(api.time.time())
        hits, _ = self.run_how(now, {}, {}, newest=now - 40)
        self.assertEqual(hits, [])
        self.assertEqual((self.seen_file()[sid][:2], self.seen_file()['_at']), ([now - 40, 'record'], now))
        with mock.patch.object(api, 'ch', side_effect=AssertionError('the page scans nothing')):
            self.assertEqual(api.vsite_last(az), (now - 40, 'record', now))
        with open(os.path.join(common.STATE_DIR, 'vsite_seen.json'), 'w') as f:
            json.dump({sid: [now - 40, 'record'], '_at': now - 3600}, f)      # the detection stopped an hour ago
        with mock.patch.object(api, 'ch', side_effect=AssertionError('the page scans nothing')):
            self.assertEqual(api.vsite_last(az), (None, 'unknown', None))

    def test_first_look_kinds(self):
        """(review) the first look: a record of the last hour is real; else the end of the last COMPLETE hour (whole UTC
        hours, as the totals' buckets; never later than the current hour's start + nothing); else none (from now)"""
        az, sid = self.sid()
        now = 1_800_000_000 + 1234                                            # 20 min 34 s into an hour
        seen, how = {}, {}
        self.run_how(now, seen, how, last_hour=now - 20 * 60)
        self.assertEqual((seen[sid], how[sid]), (now - 20 * 60, 'record'))
        seen, how = {}, {}
        _, asked = self.run_how(now, seen, how, hourly=now - now % 3600 - 3600)
        self.assertEqual((seen[sid], how[sid]), (now - now % 3600, 'hour'))   # the end of the previous hour
        agg = [p for sql, p in asked if 'agg_conv' in sql][0]
        self.assertEqual(agg['h'], now - now % 3600)                          # only complete hours, in UTC
        seen, how = {}, {}
        self.run_how(now, seen, how)
        self.assertEqual((seen[sid], how[sid]), (now, 'none'))
        self.assertEqual(self.seen_file()[sid][:2], [now, 'none'])

    def test_a_real_record_replaces_a_guess(self):
        az, sid = self.sid()
        now = 1_800_000_000
        seen, how = {sid: now}, {sid: 'none'}
        self.run_how(now + 60, seen, how, newest=now - 30)                    # older than the guess (export lag)
        self.assertEqual((seen[sid], how[sid]), (now - 30, 'record'))
        self.run_how(now + 120, seen, how, newest=now - 90)                   # an older real record never goes back
        self.assertEqual(seen[sid], now - 30)

    def test_a_failed_query_skips_the_site_only(self):
        az, sid = self.sid()
        hits, _ = self.run_how(1_800_000_000, {}, {}, fail=True)
        self.assertEqual(hits, [])
        self.assertIn('_at', self.seen_file())                                # the file is still written

    def test_the_page_says_quiet_exactly_when_the_detection_does(self):
        az, sid = self.sid()
        now = int(api.time.time())
        for t, how, quiet in ((now - 16 * 60, 'record', True), (now - 10 * 60, 'record', False), (now - 20 * 60, 'none', True)):
            with open(os.path.join(common.STATE_DIR, 'vsite_seen.json'), 'w') as f:
                json.dump({sid: [t, how], '_at': now}, f)
            hits, _ = self.run_how(now, {sid: t}, {sid: how})
            self.assertEqual(bool(hits), quiet, (t, how))
            last, h, at = api.vsite_last(az)
            page_quiet = bool(15 and last and at and at - last >= 15 * 60)
            self.assertEqual(page_quiet, quiet, (t, how))

    def test_round6_cases(self):
        """(review round 6) written while nothing arrives (state kept, no events); a site not looked at yet is
        «pending», not «detection off»; a change of its networks starts a new first look; a deleted site is dropped;
        a restart goes on from the file"""
        az, sid = self.sid()
        now = int(api.time.time())
        seen, how = {sid: now - 3600}, {sid: 'record'}
        def ch_none(sql, params=None, fmt=None, **kw):
            return [{'n': 0}] if 'exporter_stats' in sql else [{'t': 0}]
        with mock.patch.object(detect, 'ch', ch_none):
            self.assertEqual(detect.site_quiet(now, seen, how), [])                 # nothing at all arrives: no events …
        self.assertEqual((self.seen_file()[sid][:2], self.seen_file()['_at']), ([now - 3600, 'record'], now))   # … state kept
        with open(os.path.join(common.STATE_DIR, 'vsite_seen.json'), 'w') as f:
            json.dump({'_at': now}, f)
        self.assertEqual(api.vsite_last(az), (None, 'pending', now))
        self.run_how(now, seen, how, newest=now - 30)
        sig = how[sid + '\0sig']
        api.post_sites({'sites': [{'name': 'Kyiv', 'devices': ['192.0.2.1']}, {**AZ, 'id': az.get('id'), 'nets': ['10.60.0.0/16']}]})   # edited, same site
        self.run_how(now + 60, seen, how, last_hour=now - 25 * 60)                 # new networks: a new first look
        self.assertNotEqual(how[sid + '\0sig'], sig)
        self.assertEqual(seen[sid], now - 25 * 60)
        seen['gone'], how['gone'] = now, 'record'
        self.run_how(now + 120, seen, how, newest=now + 100)
        self.assertNotIn('gone', seen)
        self.assertNotIn('gone', self.seen_file())
        # (round 7) nothing arrives: the page judges no site quiet (no event either); a failing first look says «error»
        with mock.patch.object(detect, 'ch', ch_none):
            detect.site_quiet(now + 3 * 3600, seen, how)
        self.assertIs(self.seen_file()['_rx'], False)
        self.assertIsNone(api.vsite_last(common.site_named('azure', ()))[2])
        api.post_sites({'sites': [{'name': 'Kyiv', 'devices': ['192.0.2.1']}, {**AZ, 'id': az.get('id'), 'nets': ['10.70.0.0/16']}]})
        self.run_how(now + 4 * 3600, seen, how, fail=True)
        self.assertEqual(self.seen_file()[sid][:2], [0, 'error'])
        self.assertEqual(api.vsite_last(common.site_named('azure', ()))[:2], (None, 'error'))
        self.assertNotIn(sid, detect.load_vsite_seen()[0])                          # an error is never loaded as a time
        self.run_how(now + 4 * 3600 + 60, seen, how, newest=now + 4 * 3600)
        self.run_how(now + 4 * 3600 + 120, seen, how, fail=True)                   # (round 8) a known site fails: «error», not quiet
        self.assertEqual(api.vsite_last(common.site_named('azure', ()))[:2], (None, 'error'))
        self.run_how(now + 4 * 3600 + 180, seen, how, newest=now + 4 * 3600 + 170)
        s2, h2 = detect.load_vsite_seen()                                           # a restart
        self.assertEqual((s2[sid], h2[sid], h2[sid + '\0sig']), (seen[sid], 'record', how[sid + '\0sig']))

    def test_the_detection_reads_a_tunnel_site_on_its_devices(self):
        cond, p = detect.vsite_sql({'nets': ['10.9.0.0/16'], 'ifaces': [['192.0.2.2', 12]]}, {'192.0.2.2': ['192.0.2.9']})
        self.assertEqual(p['vd'], ['192.0.2.2', '192.0.2.9'])
        self.assertTrue(cond.startswith('(exporter IN {vd:Array(String)} AND ('))
        cond, p = detect.vsite_sql({'nets': ['10.9.0.0/16'], 'ifaces': []}, {'192.0.2.1': []})
        self.assertNotIn('exporter IN', cond)                                 # networks alone: any device that saw it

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
